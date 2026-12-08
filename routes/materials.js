const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express.Router();
const {
    toastPartial,
    sendToastError,
    sendUpgradeRequired,
    doSQL,
    getAuthUser,
    renderWithToast
} = require('./dbHelper');

const PHOTOS_DIR = path.join(__dirname, '..', 'public', 'photos');
fs.mkdirSync(PHOTOS_DIR, { recursive: true });

// Load express-fileupload (HTMX Lab Section 7.8), with graceful fallback if npm install hasn't been re-run yet
try {
    const upload = require('express-fileupload');
    app.use(upload());
} catch (e) {
    console.warn("Notice: 'express-fileupload' module not found in node_modules; using built-in multipart fallback.");
}

const PAGE_SIZE = 12;

function parseMultipartFallback(req, callback) {
    const contentType = req.headers['content-type'] || '';
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!match) return callback(new Error('Invalid multipart boundary'));
    const boundary = '--' + (match[1] || match[2]);

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', (err) => callback(err));
    req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const fields = {};
        let fileObj = null;
        const bBuf = Buffer.from(boundary);
        let pos = buf.indexOf(bBuf);
        while (pos !== -1) {
            const start = pos + bBuf.length;
            if (buf.slice(start, start + 2).toString() === '--') break;
            const nextPos = buf.indexOf(bBuf, start);
            if (nextPos === -1) break;
            // Strip leading CRLF and trailing CRLF
            const part = buf.slice(start + 2, nextPos - 2);
            const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
            if (headerEnd !== -1) {
                const headerStr = part.slice(0, headerEnd).toString('utf8');
                const bodyBuf = part.slice(headerEnd + 4);
                const nameMatch = headerStr.match(/name="([^"]+)"/i);
                const fileMatch = headerStr.match(/filename="([^"]*)"/i);
                if (nameMatch) {
                    const fieldName = nameMatch[1];
                    if (fileMatch && fileMatch[1]) {
                        fileObj = {
                            name: fileMatch[1],
                            data: bodyBuf,
                            mv: (dest, cb) => fs.writeFile(dest, bodyBuf, cb)
                        };
                    } else {
                        fields[fieldName] = bodyBuf.toString('utf8');
                    }
                }
            }
            pos = nextPos;
        }
        callback(null, fields, fileObj);
    });
}

function queryMaterialsBatch(req, callback) {
    const keywordRaw = (req.query.keyword || '').trim();
    const keywordParam = keywordRaw ? `%${keywordRaw}%` : '%';
    const categoryID = (req.query.categoryID || '').trim();
    const supplierID = (req.query.supplierID || '').trim();
    const sortMap = {
        newest: 'm.MaterialID DESC',
        price_asc: 'm.BasePrice ASC, m.MaterialID DESC',
        price_desc: 'm.BasePrice DESC, m.MaterialID DESC',
        name_asc: 'm.MaterialName ASC, m.MaterialID DESC'
    };
    const sortKey = sortMap[req.query.sort] ? req.query.sort : 'newest';
    const orderByClause = sortMap[sortKey];
    const page = Math.max(parseInt(req.query.page, 10) || 0, 0);
    const offset = page * PAGE_SIZE;

    const params = [keywordParam];
    let catFilter = '';
    let supFilter = '';
    if (categoryID) {
        catFilter = 'AND m.CategoryID = ?';
        params.push(categoryID);
    }
    if (supplierID) {
        supFilter = 'AND m.SupplierID = ?';
        params.push(supplierID);
    }

    const SQL = `
        SELECT m.MaterialID, m.SupplierID, m.CategoryID, m.MaterialName,
               ROUND(m.BasePrice, 2) AS BasePrice, m.Photo,
               COALESCE(c.CategoryName, 'Uncategorized') AS CategoryName,
               COALESCE(s.CompanyName, 'Unknown Supplier') AS SupplierName
        FROM MATERIAL_MVP m
        LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
        LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
        WHERE m.MaterialName LIKE ? ${catFilter} ${supFilter}
        ORDER BY ${orderByClause}
        LIMIT ${PAGE_SIZE} OFFSET ${offset}`;

    app.connection.execute(SQL, params, (err, rows) => {
        if (err) return callback(err);
        const qs = new URLSearchParams();
        if (keywordRaw) qs.set('keyword', keywordRaw);
        if (categoryID) qs.set('categoryID', categoryID);
        if (supplierID) qs.set('supplierID', supplierID);
        if (sortKey !== 'newest') qs.set('sort', sortKey);
        qs.set('page', String(page + 1));

        callback(null, {
            materials: rows || [],
            keyword: keywordRaw,
            selectedCategoryID: categoryID,
            selectedSupplierID: supplierID,
            sortKey,
            sortPriceAsc: sortKey === 'price_asc',
            sortPriceDesc: sortKey === 'price_desc',
            sortNameAsc: sortKey === 'name_asc',
            page,
            more: (rows || []).length === PAGE_SIZE,
            nextPage: `/materials/list?${qs.toString()}`
        });
    });
}

// 1. Full Materials Catalog Page (Master-Detail Category/Supplier Filters + Active Search + Infinite Scroll)
app.get(['/', ''], (req, res) => {
    const authUser = getAuthUser(req);
    queryMaterialsBatch(req, (err, batch) => {
        if (err) return sendToastError(res, err);
        app.connection.query("SELECT CategoryID, CategoryName FROM CATEGORY_PHASE2 ORDER BY CategoryID ASC", (err2, categories) => {
            app.connection.query("SELECT CompanyID, CompanyName FROM COMPANY_MVP WHERE CompanyType='Supplier' ORDER BY CompanyID ASC LIMIT 120", (err3, suppliers) => {
                const cats = (categories || []).map((c) => ({
                    ...c,
                    isSelected: String(c.CategoryID) === batch.selectedCategoryID
                }));
                const sups = (suppliers || []).map((s) => ({
                    ...s,
                    isSelected: String(s.CompanyID) === batch.selectedSupplierID,
                    isCurrentAuth: Boolean(authUser && authUser.isSupplier && authUser.companyId === s.CompanyID)
                }));

                res.render('materials/index', {
                    authUser,
                    ...batch,
                    categories: cats,
                    suppliers: sups
                });
            });
        });
    });
});

// 2. Partial List & Infinite Scroll Endpoint (HTMX Lab Section 7.4 & 7.5)
app.get('/list', (req, res) => {
    const authUser = getAuthUser(req);
    queryMaterialsBatch(req, (err, batch) => {
        if (err) return sendToastError(res, err);
        const template = batch.page === 0 ? 'materials/list' : 'materials/moreRows';
        res.render(template, {
            authUser,
            ...batch
        });
    });
});

// 2b. Export Construction Materials Price Book CSV (GET /materials/export.csv) — Pro Tier+
app.get('/export.csv', (req, res) => {
    if (!req.entitlements || !req.entitlements.canExportCsv) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Materials Price Book CSV Export');
    }
    const keywordRaw = (req.query.keyword || '').trim();
    const keywordParam = keywordRaw ? `%${keywordRaw}%` : '%';
    const categoryID = (req.query.categoryID || '').trim();
    const supplierID = (req.query.supplierID || '').trim();

    const params = [keywordParam];
    let catFilter = '';
    let supFilter = '';
    if (categoryID) {
        catFilter = 'AND m.CategoryID = ?';
        params.push(categoryID);
    }
    if (supplierID) {
        supFilter = 'AND m.SupplierID = ?';
        params.push(supplierID);
    }

    const csvSQL = `
        SELECT m.MaterialID, m.MaterialName, ROUND(m.BasePrice, 2) AS BasePrice,
               COALESCE(c.CategoryName, 'Uncategorized') AS CategoryName,
               COALESCE(s.CompanyName, 'Unknown Supplier') AS SupplierName
        FROM MATERIAL_MVP m
        LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
        LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
        WHERE m.MaterialName LIKE ? ${catFilter} ${supFilter}
        ORDER BY m.MaterialID ASC
        LIMIT 500`;

    app.connection.execute(csvSQL, params, (err, rows) => {
        if (err) return res.status(500).send('Failed to export materials CSV.');
        const esc = (v) => `"${String(v !== null && v !== undefined ? v : '').replace(/"/g, '""')}"`;
        const lines = ['MaterialID,MaterialName,CategoryName,SupplierName,BasePrice'];
        (rows || []).forEach((r) => {
            lines.push([r.MaterialID, r.MaterialName, r.CategoryName, r.SupplierName, r.BasePrice].map(esc).join(','));
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="buildsync-materials-pricebook.csv"');
        res.send(lines.join('\r\n'));
    });
});

// 3. CREATE Material (Story a - Supplier posts new product + BasePrice)
app.post('/add', (req, res) => {
    const authUser = getAuthUser(req);
    const supplierId = req.body.SupplierID || (authUser && authUser.isSupplier ? authUser.companyId : null);
    const categoryId = req.body.CategoryID || null;
    const materialName = (req.body.MaterialName || '').trim();
    const basePrice = parseFloat(req.body.BasePrice);

    if (!supplierId || !materialName || isNaN(basePrice) || basePrice < 0) {
        return sendToastError(res, 'Please provide Supplier, Material Name, and a valid Base Price.');
    }

    const SQL = "INSERT INTO MATERIAL_MVP (SupplierID, CategoryID, MaterialName, BasePrice) VALUES (?, ?, ?, ?)";
    doSQL(app.connection, SQL, [supplierId, categoryId, materialName, basePrice], res, (result) => {
        const fetchSQL = `
            SELECT m.MaterialID, m.SupplierID, m.CategoryID, m.MaterialName,
                   ROUND(m.BasePrice, 2) AS BasePrice, m.Photo,
                   COALESCE(c.CategoryName, 'Uncategorized') AS CategoryName,
                   COALESCE(s.CompanyName, 'Unknown Supplier') AS SupplierName
            FROM MATERIAL_MVP m
            LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
            LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
            WHERE m.MaterialID = ?`;
        doSQL(app.connection, fetchSQL, [result.insertId], res, (rows) => {
            renderWithToast(
                res,
                'materials/row',
                { ...rows[0], authUser },
                `Added material "${materialName}" (#${result.insertId}) to catalog!`
            );
        });
    });
});

// 4a. GET Inline Edit Row Form for a Material (HTMX Lab Section 6.4)
app.get('/edit/:id', (req, res) => {
    const SQL = `
        SELECT m.MaterialID, m.SupplierID, m.CategoryID, m.MaterialName,
               ROUND(m.BasePrice, 2) AS BasePrice, m.Photo,
               COALESCE(s.CompanyName, 'Unknown Supplier') AS SupplierName
        FROM MATERIAL_MVP m
        LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
        WHERE m.MaterialID = ?`;
    doSQL(app.connection, SQL, [req.params.id], res, (rows) => {
        if (!rows || rows.length === 0) return sendToastError(res, 'Material not found.');
        app.connection.query("SELECT CategoryID, CategoryName FROM CATEGORY_PHASE2 ORDER BY CategoryID ASC", (cErr, categories) => {
            const mat = rows[0];
            const cats = (categories || []).map((c) => ({
                ...c,
                isSelected: c.CategoryID === mat.CategoryID
            }));
            res.render('materials/edit', { ...mat, categories: cats });
        });
    });
});

// 4b. PUT Update Material inline (and fallback POST)
function handleUpdateMaterial(req, res) {
    const id = req.params.id;
    const authUser = getAuthUser(req);
    const showRow = (toastMsg = null) => {
        const fetchSQL = `
            SELECT m.MaterialID, m.SupplierID, m.CategoryID, m.MaterialName,
                   ROUND(m.BasePrice, 2) AS BasePrice, m.Photo,
                   COALESCE(c.CategoryName, 'Uncategorized') AS CategoryName,
                   COALESCE(s.CompanyName, 'Unknown Supplier') AS SupplierName
            FROM MATERIAL_MVP m
            LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
            LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
            WHERE m.MaterialID = ?`;
        doSQL(app.connection, fetchSQL, [id], res, (rows) => {
            if (!rows || rows.length === 0) return sendToastError(res, 'Material not found.');
            renderWithToast(res, 'materials/row', { ...rows[0], authUser }, toastMsg);
        });
    };

    if (req.body.action === 'cancel') {
        return showRow(null);
    }

    const name = (req.body.MaterialName || '').trim();
    const catId = req.body.CategoryID || null;
    const price = parseFloat(req.body.BasePrice);
    if (!name || isNaN(price) || price < 0) {
        return sendToastError(res, 'Valid Material Name and Base Price are required.');
    }

    const SQL = "UPDATE MATERIAL_MVP SET MaterialName = ?, CategoryID = ?, BasePrice = ? WHERE MaterialID = ?";
    doSQL(app.connection, SQL, [name, catId, price, id], res, () => {
        showRow(`Updated Material #${id} ("${name}")!`);
    });
}

app.put('/:id', handleUpdateMaterial);
app.post('/edit/:id', handleUpdateMaterial);

// 5. DELETE Material via hx-delete (with FK constraint toast protection)
function handleDeleteMaterial(req, res) {
    const id = req.params.id;
    const SQL = "DELETE FROM MATERIAL_MVP WHERE MaterialID = ?";
    doSQL(app.connection, SQL, [id], res, () => {
        res.send(toastPartial(`Deleted Material #${id} from catalog.`, 'warning'));
    });
}

app.delete('/:id', handleDeleteMaterial);
app.post('/delete/:id', handleDeleteMaterial);

// 6. PHOTO UPLOAD (HTMX Lab Section 7.8: GET /materials/upload/:id & POST /materials/upload)
app.get('/upload/:id', (req, res) => {
    res.render('materials/upload', { MaterialID: req.params.id });
});

app.post('/upload', (req, res) => {
    const processUpload = (materialId, photoFile) => {
        if (!materialId || !photoFile || !photoFile.name) {
            return sendToastError(res, 'Please choose an image file (.png, .jpg, .webp) before clicking Upload.');
        }
        const ext = path.extname(photoFile.name).replace('.', '').toLowerCase() || 'png';
        const allowed = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'];
        if (!allowed.includes(ext)) {
            return sendToastError(res, 'Unsupported image format. Allowed: PNG, JPG, WEBP, GIF, SVG.');
        }
        const timestamp = Math.floor(Date.now() / 1000);
        const filename = `${materialId}-${timestamp}.${ext}`;
        const destPath = path.join(PHOTOS_DIR, filename);
        const publicUrl = `/photos/${filename}`;

        photoFile.mv(destPath, (mvErr) => {
            if (mvErr) {
                return sendToastError(res, mvErr, 'Failed to save uploaded photo.');
            }
            const SQL = "UPDATE MATERIAL_MVP SET Photo = ? WHERE MaterialID = ?";
            doSQL(app.connection, SQL, [publicUrl, materialId], res, () => {
                renderWithToast(res, 'materials/uploaded', {
                    MaterialID: materialId,
                    Photo: publicUrl
                }, `Uploaded photo for Material #${materialId}! (Click image anytime to replace)`);
            });
        });
    };

    if (req.files && req.files.photo) {
        return processUpload(req.body.MaterialID, req.files.photo);
    }
    if ((req.headers['content-type'] || '').includes('multipart/form-data')) {
        return parseMultipartFallback(req, (err, fields, fileObj) => {
            if (err) return sendToastError(res, err, 'Multipart upload parse error.');
            processUpload(fields.MaterialID, fileObj);
        });
    }
    return sendToastError(res, 'No image file selected.');
});

// 7. Quick Add Material directly into Contractor's Open Draft RFQ
app.post('/:id/quick-add-rfq', (req, res) => {
    const materialId = req.params.id;
    const authUser = getAuthUser(req);

    const resolveContractor = (cb) => {
        if (authUser && authUser.isContractor) {
            return cb(null, authUser.companyId, authUser.userId);
        }
        const q = `
            SELECT c.CompanyID, u.UserID
            FROM COMPANY_MVP c
            JOIN USER_MVP u ON c.CompanyID = u.CompanyID
            WHERE c.CompanyType = 'Contractor'
            ORDER BY c.CompanyID ASC LIMIT 1`;
        app.connection.query(q, (err, rows) => {
            if (err || !rows || rows.length === 0) return cb(err || 'No Contractor account available. Please sign in as Contractor.');
            cb(null, rows[0].CompanyID, rows[0].UserID);
        });
    };

    resolveContractor((cErr, contractorId, userId) => {
        if (cErr) return sendToastError(res, cErr);

        app.connection.execute(
            "SELECT MaterialName, BasePrice FROM MATERIAL_MVP WHERE MaterialID = ?",
            [materialId],
            (mErr, matRows) => {
                if (mErr || !matRows || matRows.length === 0) return sendToastError(res, mErr || 'Material not found.');
                const mat = matRows[0];

                app.connection.execute(
                    "SELECT OrderID FROM ORDER_MVP WHERE ContractorID = ? AND Status = 'Draft' ORDER BY OrderID DESC LIMIT 1",
                    [contractorId],
                    (oErr, oRows) => {
                        if (oErr) return sendToastError(res, oErr);

                        const addItemToDraft = (draftOrderId) => {
                            const insSQL = `
                                INSERT INTO ORDER_ITEM_MVP (OrderID, MaterialID, Quantity, UnitPrice)
                                VALUES (?, ?, 10, ?)
                                ON DUPLICATE KEY UPDATE Quantity = Quantity + 10`;
                            app.connection.execute(insSQL, [draftOrderId, materialId, mat.BasePrice], (iErr) => {
                                if (iErr) return sendToastError(res, iErr);
                                res.set('HX-Retarget', '#toast');
                                res.set('HX-Reswap', 'innerHTML');
                                res.send(`<div class="alert alert-success shadow border-0 d-flex align-items-center justify-content-between gap-3 mb-2 toast-alert" hx-on::after:process="setTimeout(() => this.remove(), 4500)">
                                    <div><i class="bi bi-cart-check-fill me-2"></i>Added 10x <strong>${mat.MaterialName}</strong> to Draft RFQ <strong>#${draftOrderId}</strong>!</div>
                                    <button type="button" class="btn btn-sm btn-dark" hx-get="/orders/${draftOrderId}/items" hx-target="#main" hx-push-url="true">View Cart</button>
                                </div>`);
                            });
                        };

                        if (oRows && oRows.length > 0) {
                            addItemToDraft(oRows[0].OrderID);
                        } else {
                            app.connection.execute(
                                "INSERT INTO ORDER_MVP (ContractorID, CreatedBy_UserID, OrderDate, Status) VALUES (?, ?, CURDATE(), 'Draft')",
                                [contractorId, userId],
                                (newErr, newRes) => {
                                    if (newErr) return sendToastError(res, newErr);
                                    addItemToDraft(newRes.insertId);
                                }
                            );
                        }
                    }
                );
            }
        );
    });
});

module.exports = app;

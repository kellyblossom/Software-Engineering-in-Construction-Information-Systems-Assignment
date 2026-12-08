const express = require('express');
const app = express.Router();
const {
    toastPartial,
    sendToastError,
    sendUpgradeRequired,
    doSQL,
    getAuthUser,
    renderWithToast
} = require('./dbHelper');

const PAGE_SIZE = 15;

function decorateCompany(c) {
    return {
        ...c,
        PlanLabel: c.PlanName || 'Freemium (Default)',
        RatingAvg: c.RatingAvg !== null && c.RatingAvg !== undefined ? Number(c.RatingAvg).toFixed(1) : '4.5',
        RatingCount: Number(c.RatingCount || 1),
        isBlacklisted: Boolean(c.IsBlacklisted),
        BlacklistReason: c.BlacklistReason || '',
        isContractor: c.CompanyType === 'Contractor',
        isSupplier: c.CompanyType === 'Supplier'
    };
}

function queryCompaniesBatch(req, callback) {
    const keywordRaw = (req.query.keyword || '').trim();
    const keywordParam = keywordRaw ? `%${keywordRaw}%` : '%';
    const roleFilter = (req.query.role === 'Contractor' || req.query.role === 'Supplier') ? req.query.role : '';
    const hideBlacklisted = req.query.hideBlacklisted === '1';
    const page = Math.max(parseInt(req.query.page, 10) || 0, 0);
    const offset = page * PAGE_SIZE;

    const params = [keywordParam, keywordParam];
    let roleSQL = '';
    let blSQL = '';
    if (roleFilter) {
        roleSQL = 'AND c.CompanyType = ?';
        params.push(roleFilter);
    }
    if (hideBlacklisted) {
        blSQL = 'AND c.IsBlacklisted = 0';
    }

    const SQL = `
        SELECT c.CompanyID, c.PlanID, c.CompanyName, c.TaxCode, c.CompanyType, c.Address,
               c.SubscriptionStartDate, c.TrialEndDate,
               c.RatingAvg, c.RatingCount, c.IsBlacklisted, c.BlacklistReason,
               p.PlanName
        FROM COMPANY_MVP c
        LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
        WHERE c.CompanyID <> 999999999
          AND (c.CompanyName LIKE ? OR c.TaxCode LIKE ?)
          ${roleSQL} ${blSQL}
        ORDER BY c.IsBlacklisted ASC, c.RatingAvg DESC, c.CompanyID DESC
        LIMIT ${PAGE_SIZE} OFFSET ${offset}`;

    app.connection.execute(SQL, params, (err, rows) => {
        if (err) return callback(err);
        const qs = new URLSearchParams();
        if (keywordRaw) qs.set('keyword', keywordRaw);
        if (roleFilter) qs.set('role', roleFilter);
        if (hideBlacklisted) qs.set('hideBlacklisted', '1');
        qs.set('page', String(page + 1));

        callback(null, {
            companies: (rows || []).map(decorateCompany),
            keyword: keywordRaw,
            roleFilter,
            hideBlacklisted,
            isRoleContractor: roleFilter === 'Contractor',
            isRoleSupplier: roleFilter === 'Supplier',
            page,
            more: (rows || []).length === PAGE_SIZE,
            nextPage: `/companies/list?${qs.toString()}`
        });
    });
}

function renderCompaniesPage(req, res, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    queryCompaniesBatch(req, (err, batch) => {
        if (err) return sendToastError(res, err);

        const countSQL = `
            SELECT
                SUM(CASE WHEN CompanyType = 'Contractor' THEN 1 ELSE 0 END) AS contractorCount,
                SUM(CASE WHEN CompanyType = 'Supplier' THEN 1 ELSE 0 END) AS supplierCount
            FROM COMPANY_MVP
            WHERE CompanyID <> 999999999`;

        app.connection.query(countSQL, (cErr, cRows) => {
            const counts = (!cErr && cRows && cRows[0]) ? cRows[0] : { contractorCount: 0, supplierCount: 0 };
            if (authUser && authUser.companyId) {
                const profileSQL = `
                    SELECT c.*, p.PlanName, p.BillingCycle
                    FROM COMPANY_MVP c
                    LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
                    WHERE c.CompanyID = ?`;
                app.connection.execute(profileSQL, [authUser.companyId], (pErr, pRows) => {
                    renderWithToast(res, 'companies/index', {
                        authUser,
                        counts,
                        myCompany: (!pErr && pRows && pRows[0]) ? decorateCompany(pRows[0]) : null,
                        ...batch
                    }, toastMsg, toastType);
                });
            } else {
                renderWithToast(res, 'companies/index', {
                    authUser,
                    counts,
                    myCompany: null,
                    ...batch
                }, toastMsg, toastType);
            }
        });
    });
}

// 1. Full Partner Companies Directory & Logged-In Profile Page (BC1, BS2, BC7, BS4)
app.get(['/', ''], (req, res) => {
    renderCompaniesPage(req, res);
});

// 2. Partial List & Infinite Scroll for Companies Directory
app.get('/list', (req, res) => {
    queryCompaniesBatch(req, (err, batch) => {
        if (err) return sendToastError(res, err);
        const template = batch.page === 0 ? 'companies/list' : 'companies/moreRows';
        res.render(template, batch);
    });
});

// 2b. Export Verified Partner Directory CSV (GET /companies/export.csv) — Pro Tier+
app.get('/export.csv', (req, res) => {
    if (!req.entitlements || !req.entitlements.canExportCsv) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Partner Directory CSV Export');
    }
    const csvSQL = `
        SELECT c.CompanyID, c.CompanyType, c.CompanyName, c.TaxCode,
               COALESCE(c.Address, '') AS Address,
               COALESCE(p.PlanName, 'Freemium') AS PlanName
        FROM COMPANY_MVP c
        LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
        WHERE c.CompanyID <> 999999999
        ORDER BY c.CompanyID ASC
        LIMIT 600`;
    app.connection.query(csvSQL, (err, rows) => {
        if (err) return res.status(500).send('Failed to export partner companies CSV.');
        const esc = (v) => `"${String(v !== null && v !== undefined ? v : '').replace(/"/g, '""')}"`;
        const lines = ['CompanyID,CompanyType,CompanyName,TaxCode,Address,SubscriptionPlan'];
        (rows || []).forEach((r) => {
            lines.push([r.CompanyID, r.CompanyType, r.CompanyName, r.TaxCode, r.Address, r.PlanName].map(esc).join(','));
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="buildsync-partner-companies.csv"');
        res.send(lines.join('\r\n'));
    });
});

// 3. CREATE New Partner Company (Also auto-creates representative USER_MVP row)
app.post('/add', (req, res) => {
    const name = (req.body.CompanyName || '').trim();
    const tax = (req.body.TaxCode || '').trim();
    const type = req.body.CompanyType === 'Supplier' ? 'Supplier' : 'Contractor';
    const address = (req.body.Address || '').trim();

    if (!name || !tax) {
        return sendToastError(res, 'Company Name and Tax Code are required.');
    }

    const SQL = "INSERT INTO COMPANY_MVP (CompanyName, TaxCode, CompanyType, Address) VALUES (?, ?, ?, ?)";
    doSQL(app.connection, SQL, [name, tax, type, address], res, (result) => {
        const newId = result.insertId;
        const autoEmail = `company${newId}@buildsync.local`;
        app.connection.execute(
            "INSERT IGNORE INTO USER_MVP (CompanyID, Email, Role, Password) VALUES (?, ?, 'Admin', '123456')",
            [newId, autoEmail],
            () => {
                renderWithToast(res, 'companies/row', decorateCompany({
                    CompanyID: newId,
                    CompanyName: name,
                    TaxCode: tax,
                    CompanyType: type,
                    Address: address,
                    PlanName: null
                }), `Registered ${type} "${name}" (#${newId})! Login email: ${autoEmail}`);
            }
        );
    });
});

// 4a. GET Inline Edit Form for a Company Row
app.get('/edit/:id', (req, res) => {
    const SQL = "SELECT CompanyID, CompanyName, TaxCode, CompanyType, Address FROM COMPANY_MVP WHERE CompanyID = ?";
    doSQL(app.connection, SQL, [req.params.id], res, (rows) => {
        if (!rows || rows.length === 0) return sendToastError(res, 'Company not found.');
        res.render('companies/edit', decorateCompany(rows[0]));
    });
});

// 4b. PUT / POST Update Company Profile & Settings
function handleUpdateCompany(req, res) {
    const id = req.params.id;
    const showRow = (toastMsg = null) => {
        const SQL = `
            SELECT c.*, p.PlanName
            FROM COMPANY_MVP c
            LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
            WHERE c.CompanyID = ?`;
        doSQL(app.connection, SQL, [id], res, (rows) => {
            if (!rows || rows.length === 0) return sendToastError(res, 'Company not found.');
            renderWithToast(res, 'companies/row', decorateCompany(rows[0]), toastMsg);
        });
    };

    if (req.body.action === 'cancel') {
        return showRow(null);
    }

    const name = (req.body.CompanyName || '').trim();
    const tax = (req.body.TaxCode || '').trim();
    const addr = (req.body.Address || '').trim();
    if (!name || !tax) {
        return sendToastError(res, 'Company Name and Tax Code cannot be empty.');
    }

    const SQL = "UPDATE COMPANY_MVP SET CompanyName = ?, TaxCode = ?, Address = ? WHERE CompanyID = ?";
    doSQL(app.connection, SQL, [name, tax, addr, id], res, () => {
        if (req.body.fromProfileCard === '1') {
            return renderCompaniesPage(req, res, `Updated organization profile for "${name}"!`);
        }
        showRow(`Updated profile for "${name}" (#${id})!`);
    });
}

app.put('/:id', handleUpdateCompany);
app.post('/edit/:id', handleUpdateCompany);

// 5. DELETE Company (Protected by FK error handler toast)
function handleDeleteCompany(req, res) {
    const id = req.params.id;
    app.connection.execute("DELETE FROM USER_MVP WHERE CompanyID = ? AND UserID NOT IN (SELECT CreatedBy_UserID FROM ORDER_MVP)", [id], () => {
        doSQL(app.connection, "DELETE FROM COMPANY_MVP WHERE CompanyID = ?", [id], res, () => {
            res.send(toastPartial(`Deleted Company #${id}.`, 'warning'));
        });
    });
}

app.delete('/:id', handleDeleteCompany);
app.post('/delete/:id', handleDeleteCompany);

// 6. POST 5-Star Supplier / Partner Rating (Proposal §3, §4 Pro Tier+, §6)
app.post('/:id/rate', (req, res) => {
    if (!req.entitlements || !req.entitlements.canRateSuppliers) {
        return sendUpgradeRequired(req, res, 'Pro Tier', '5-Star Supplier Rating System');
    }
    const id = req.params.id;
    const stars = Math.min(5, Math.max(1, parseInt(req.body.stars, 10) || 5));
    const updSQL = `
        UPDATE COMPANY_MVP
        SET RatingAvg = ROUND(((RatingAvg * RatingCount) + ?) / (RatingCount + 1), 2),
            RatingCount = RatingCount + 1
        WHERE CompanyID = ?`;
    doSQL(app.connection, updSQL, [stars, id], res, () => {
        const fetchSQL = `
            SELECT c.*, p.PlanName
            FROM COMPANY_MVP c
            LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
            WHERE c.CompanyID = ?`;
        doSQL(app.connection, fetchSQL, [id], res, (rows) => {
            if (!rows || rows.length === 0) return sendToastError(res, 'Company not found.');
            renderWithToast(res, 'companies/row', decorateCompany(rows[0]), `Rated "${rows[0].CompanyName}" ${stars}/5 stars!`);
        });
    });
});

// 7. POST Toggle Supplier Blacklist Flag (Proposal §3, §4 Pro Tier+, §6, UML Site Manager)
app.post('/:id/blacklist', (req, res) => {
    if (!req.entitlements || !req.entitlements.canRateSuppliers) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Supplier Blacklist & Risk Flagging');
    }
    const id = req.params.id;
    const reason = (req.body.reason || 'Late delivery / QC non-compliance').trim().slice(0, 240);
    app.connection.execute("SELECT IsBlacklisted, CompanyName FROM COMPANY_MVP WHERE CompanyID = ?", [id], (err, rows) => {
        if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Company not found.');
        const nextFlag = rows[0].IsBlacklisted ? 0 : 1;
        const nextReason = nextFlag ? reason : null;
        doSQL(
            app.connection,
            "UPDATE COMPANY_MVP SET IsBlacklisted = ?, BlacklistReason = ? WHERE CompanyID = ?",
            [nextFlag, nextReason, id],
            res,
            () => {
                const fetchSQL = `
                    SELECT c.*, p.PlanName
                    FROM COMPANY_MVP c
                    LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
                    WHERE c.CompanyID = ?`;
                doSQL(app.connection, fetchSQL, [id], res, (r2) => {
                    const msg = nextFlag
                        ? `Blacklisted "${rows[0].CompanyName}" (${reason}) — flagged across procurement!`
                        : `Restored "${rows[0].CompanyName}" from Blacklist to active partner status.`;
                    renderWithToast(res, 'companies/row', decorateCompany(r2[0]), msg, nextFlag ? 'warning' : 'success');
                });
            }
        );
    });
});

module.exports = app;

const express = require('express');
const app = express.Router();
const {
    toastPartial,
    sendToastError,
    sendUpgradeRequired,
    getAuthUser,
    renderWithToast
} = require('./dbHelper');

function decorateOrder(o) {
    const isAwarded = o.Status === 'Approved' || o.Status === 'Shipped' || o.Status === 'Delivered';
    return {
        ...o,
        EstimatedTotal: o.EstimatedTotal !== null && o.EstimatedTotal !== undefined ? Number(o.EstimatedTotal).toFixed(2) : '0.00',
        isDraft: o.Status === 'Draft',
        isPending: o.Status === 'Pending',
        isApproved: o.Status === 'Approved',
        isShipped: o.Status === 'Shipped',
        isDelivered: o.Status === 'Delivered',
        isRejected: o.Status === 'Rejected',
        hasCocq: Boolean(o.COCQCertRef),
        isAwarded
    };
}

function renderOrders(req, res, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    const validStatuses = ['Draft', 'Pending', 'Approved', 'Shipped', 'Delivered', 'Rejected'];
    const statusFilter = validStatuses.includes(req.query.status) ? req.query.status : '';
    const mineOnly = req.query.mine === '1' && authUser && authUser.isContractor;

    const conditions = [];
    const params = [];
    if (statusFilter) {
        conditions.push('o.Status = ?');
        params.push(statusFilter);
    }
    if (mineOnly) {
        conditions.push('o.ContractorID = ?');
        params.push(authUser.companyId);
    }
    const whereSQL = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

    const orderSQL = `
        SELECT o.OrderID, o.ContractorID, o.OrderDate, o.Status,
               o.COCQCertRef, o.QualityStatus, o.InspectionNotes,
               c.CompanyName AS ContractorName,
               (SELECT COUNT(*) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID) AS ItemCount,
               COALESCE((SELECT SUM(oi.Quantity * oi.UnitPrice) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID), 0) AS EstimatedTotal
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        ${whereSQL}
        ORDER BY o.OrderID DESC
        LIMIT 25`;

    const quoteSQL = `
        SELECT q.QuoteID, q.OrderID, q.SupplierID, ROUND(q.QuotedTotal, 2) AS QuotedTotal, q.Status,
               s.CompanyName AS SupplierName,
               o.Status AS OrderStatus,
               c.CompanyName AS ContractorName,
               ROUND(COALESCE((SELECT SUM(oi.Quantity * oi.UnitPrice) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = q.OrderID), 0), 2) AS BaseEstimate,
               (SELECT COUNT(*) FROM QUOTE_ITEM_PHASE2 qi WHERE qi.QuoteID = q.QuoteID) AS LineItemCount
        FROM QUOTE_MVP q
        LEFT JOIN COMPANY_MVP s ON q.SupplierID = s.CompanyID
        LEFT JOIN ORDER_MVP o ON q.OrderID = o.OrderID
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        ORDER BY q.OrderID DESC, q.QuotedTotal ASC
        LIMIT 40`;

    const summaryWhere = mineOnly ? 'WHERE ContractorID = ?' : '';
    const summaryParams = mineOnly ? [authUser.companyId] : [];
    const summarySQL = `
        SELECT
            SUM(CASE WHEN Status = 'Draft' THEN 1 ELSE 0 END) AS draftCount,
            SUM(CASE WHEN Status = 'Pending' THEN 1 ELSE 0 END) AS pendingCount,
            SUM(CASE WHEN Status IN ('Approved', 'Shipped', 'Delivered') THEN 1 ELSE 0 END) AS awardedCount,
            ROUND(COALESCE((
                SELECT SUM(q.QuotedTotal)
                FROM QUOTE_MVP q
                JOIN ORDER_MVP o2 ON q.OrderID = o2.OrderID
                WHERE q.Status = 'Accepted' ${mineOnly ? 'AND o2.ContractorID = ?' : ''}
            ), 0), 2) AS acceptedSpend
        FROM ORDER_MVP
        ${summaryWhere}`;
    const summaryExecParams = mineOnly ? [authUser.companyId, authUser.companyId] : summaryParams;

    app.connection.execute(orderSQL, params, (err, orders) => {
        if (err) return sendToastError(res, err);
        app.connection.query("SELECT CompanyID, CompanyName FROM COMPANY_MVP WHERE CompanyType='Contractor' ORDER BY CompanyID ASC LIMIT 100", (err2, contractors) => {
            app.connection.query(quoteSQL, (err3, rawQuotes) => {
                app.connection.execute(summarySQL, summaryExecParams, (err4, sumRows) => {
                    // Compute lowest pending bid per OrderID for Quote Comparison (BC5)
                    const minByOrder = {};
                    (rawQuotes || []).forEach((q) => {
                        const val = parseFloat(q.QuotedTotal);
                        if (!isNaN(val)) {
                            if (minByOrder[q.OrderID] === undefined || val < minByOrder[q.OrderID]) {
                                minByOrder[q.OrderID] = val;
                            }
                        }
                    });

                    const quotes = (rawQuotes || []).map((q) => {
                        const val = parseFloat(q.QuotedTotal);
                        const base = parseFloat(q.BaseEstimate) || 0;
                        const diff = base > 0 ? ((base - val) / base * 100).toFixed(1) : null;
                        return {
                            ...q,
                            isPending: q.Status === 'Pending' && q.OrderStatus === 'Pending',
                            isAccepted: q.Status === 'Accepted',
                            isRejected: q.Status === 'Rejected',
                            isLowestBid: !isNaN(val) && minByOrder[q.OrderID] === val,
                            hasLineItems: q.LineItemCount > 0,
                            savingsPercent: diff && parseFloat(diff) > 0 ? diff : null
                        };
                    });

                    const today = new Date().toISOString().slice(0, 10);
                    const contractorsWithSelected = (contractors || []).map((c) => ({
                        ...c,
                        isCurrentAuth: Boolean(authUser && authUser.isContractor && authUser.companyId === c.CompanyID)
                    }));

                    const rawSummary = (!err4 && sumRows && sumRows[0]) ? sumRows[0] : {};
                    const summary = {
                        draftCount: rawSummary.draftCount || 0,
                        pendingCount: rawSummary.pendingCount || 0,
                        awardedCount: rawSummary.awardedCount || 0,
                        acceptedSpend: Number(rawSummary.acceptedSpend || 0).toFixed(2)
                    };

                    const activeStatus = statusFilter || 'All';
                    renderWithToast(res, 'orders/index', {
                        authUser,
                        today,
                        mineOnly,
                        activeStatus,
                        summary,
                        filterAll: activeStatus === 'All',
                        filterDraft: activeStatus === 'Draft',
                        filterPending: activeStatus === 'Pending',
                        filterApproved: activeStatus === 'Approved',
                        filterShipped: activeStatus === 'Shipped',
                        filterDelivered: activeStatus === 'Delivered',
                        filterRejected: activeStatus === 'Rejected',
                        orders: (orders || []).map(decorateOrder),
                        contractors: contractorsWithSelected,
                        quotes
                    }, toastMsg, toastType);
                });
            });
        });
    });
}

// Helper: Resolve a valid CreatedBy_UserID for a ContractorID (satisfies fk_order_user NOT NULL)
function resolveCreatorUserId(contractorId, authUser, callback) {
    if (authUser && authUser.userId && authUser.companyId === Number(contractorId)) {
        return callback(null, authUser.userId);
    }
    app.connection.execute(
        "SELECT UserID FROM USER_MVP WHERE CompanyID = ? ORDER BY UserID ASC LIMIT 1",
        [contractorId],
        (err, rows) => {
            if (err) return callback(err);
            if (rows && rows.length > 0) {
                return callback(null, rows[0].UserID);
            }
            const autoEmail = `contractor_${contractorId}_${Date.now()}@buildsync.local`;
            app.connection.execute(
                "INSERT INTO USER_MVP (CompanyID, Email, Role, Password) VALUES (?, ?, 'Procurement Officer', '123456')",
                [contractorId, autoEmail],
                (insErr, resData) => {
                    if (insErr) return callback(insErr);
                    callback(null, resData.insertId);
                }
            );
        }
    );
}

// 1. READ: View Orders / RFQs & Quote Comparison (BC4, BC5)
app.get(['/', ''], (req, res) => {
    renderOrders(req, res);
});

// 1b. EXPORT CSV: Download Contractor Procurement Orders Report (GET /orders/export.csv) — Pro Tier+
app.get('/export.csv', (req, res) => {
    if (!req.entitlements || !req.entitlements.canExportCsv) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Orders CSV Report Export');
    }
    const validStatuses = ['Draft', 'Pending', 'Approved', 'Shipped', 'Delivered'];
    const statusFilter = validStatuses.includes(req.query.status) ? req.query.status : '';
    const whereSQL = statusFilter ? 'WHERE o.Status = ?' : '';
    const params = statusFilter ? [statusFilter] : [];

    const csvSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status,
               COALESCE(c.CompanyName, '') AS ContractorName,
               (SELECT COUNT(*) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID) AS ItemCount,
               ROUND(COALESCE((SELECT SUM(oi.Quantity * oi.UnitPrice) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID), 0), 2) AS BaseEstimate,
               COALESCE((SELECT ROUND(q.QuotedTotal, 2) FROM QUOTE_MVP q WHERE q.OrderID = o.OrderID AND q.Status = 'Accepted' LIMIT 1), '') AS AcceptedQuoteTotal
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        ${whereSQL}
        ORDER BY o.OrderID DESC
        LIMIT 200`;

    app.connection.execute(csvSQL, params, (err, rows) => {
        if (err) return res.status(500).send('Failed to export orders CSV.');
        const esc = (v) => `"${String(v !== null && v !== undefined ? v : '').replace(/"/g, '""')}"`;
        const lines = ['OrderID,OrderDate,Status,ContractorName,ItemCount,BaseEstimate,AcceptedQuoteTotal'];
        (rows || []).forEach((r) => {
            lines.push([r.OrderID, r.OrderDate, r.Status, r.ContractorName, r.ItemCount, r.BaseEstimate, r.AcceptedQuoteTotal].map(esc).join(','));
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="buildsync-orders-report.csv"');
        res.send(lines.join('\r\n'));
    });
});

// 2. CREATE: Create new Order / RFQ in 'Draft' status (Story b)
app.post('/add', (req, res) => {
    const authUser = getAuthUser(req);
    const contractorId = req.body.ContractorID || (authUser && authUser.isContractor ? authUser.companyId : null);
    const orderDate = req.body.OrderDate || new Date().toISOString().slice(0, 10);

    if (!contractorId) {
        return sendToastError(res, 'Please select a Contractor company (or sign in as a Contractor).');
    }

    const createDraftOrder = () => {
        resolveCreatorUserId(contractorId, authUser, (uErr, creatorUserId) => {
            if (uErr) return sendToastError(res, uErr);

            const SQL = "INSERT INTO ORDER_MVP (ContractorID, CreatedBy_UserID, OrderDate, Status) VALUES (?, ?, ?, 'Draft')";
            app.connection.execute(SQL, [contractorId, creatorUserId, orderDate], (err, result) => {
                if (err) return sendToastError(res, err);
                renderOrders(req, res, `Draft RFQ #${result.insertId} created! Add materials to cart before sending to suppliers.`);
            });
        });
    };

    const maxProjects = req.entitlements ? req.entitlements.maxProjects : 2;
    if (maxProjects !== null && maxProjects !== undefined) {
        const quotaSQL = `
            SELECT COUNT(*) AS activeCnt
            FROM ORDER_MVP
            WHERE ContractorID = ? AND Status IN ('Draft', 'Pending') AND OrderDate >= '2026-01-01'`;
        app.connection.execute(quotaSQL, [contractorId], (qErr, qRows) => {
            if (qErr) return sendToastError(res, qErr);
            const activeCnt = (qRows && qRows[0]) ? Number(qRows[0].activeCnt) : 0;
            if (activeCnt >= maxProjects) {
                const nextTier = (req.entitlements && req.entitlements.isFreemium) ? 'Pro Tier' : 'Enterprise';
                return sendUpgradeRequired(req, res, nextTier, `Active RFQ Quota Reached (${activeCnt}/${maxProjects} open RFQs)`);
            }
            createDraftOrder();
        });
    } else {
        createDraftOrder();
    }
});

// 3a. INLINE EDIT FORM (HTMX Lab Section 6.4): GET /orders/edit/:id
app.get('/edit/:id', (req, res) => {
    const SQL = `
        SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName,
               (SELECT COUNT(*) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID) AS ItemCount,
               COALESCE((SELECT SUM(oi.Quantity * oi.UnitPrice) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID), 0) AS EstimatedTotal
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        WHERE o.OrderID = ?`;
    app.connection.execute(SQL, [req.params.id], (err, rows) => {
        if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Order not found.');
        if (rows[0].Status !== 'Draft') {
            return sendToastError(res, 'Only Draft RFQs can be edited (locked after sending to suppliers).');
        }
        res.render('orders/editRow', decorateOrder(rows[0]));
    });
});

// 3b. UPDATE Draft Order Date via HTMX PUT (and fallback POST): /orders/:id
function handleUpdateDraftOrder(req, res) {
    const orderId = req.params.id;
    const fetchRowAndRender = (toastMsg = null) => {
        const SQL = `
            SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName,
                   (SELECT COUNT(*) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID) AS ItemCount,
                   COALESCE((SELECT SUM(oi.Quantity * oi.UnitPrice) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID), 0) AS EstimatedTotal
            FROM ORDER_MVP o
            LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
            WHERE o.OrderID = ?`;
        app.connection.execute(SQL, [orderId], (err, rows) => {
            if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Order not found.');
            renderWithToast(res, 'orders/row', decorateOrder(rows[0]), toastMsg, 'success');
        });
    };

    if (req.body.action === 'cancel') {
        return fetchRowAndRender(null);
    }

    const SQL = "UPDATE ORDER_MVP SET OrderDate = ? WHERE OrderID = ? AND Status = 'Draft'";
    app.connection.execute(SQL, [req.body.OrderDate, orderId], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) {
            return sendToastError(res, 'Cannot update RFQ: it has already been sent to suppliers.');
        }
        fetchRowAndRender(`Updated Draft RFQ #${orderId} date to ${req.body.OrderDate}.`);
    });
}

app.put('/:id', handleUpdateDraftOrder);
app.post('/edit/:id', (req, res) => {
    const SQL = "UPDATE ORDER_MVP SET OrderDate = ? WHERE OrderID = ? AND Status = 'Draft'";
    app.connection.execute(SQL, [req.body.OrderDate, req.params.id], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) return sendToastError(res, 'RFQ is locked and cannot be edited.');
        renderOrders(req, res, `Updated Draft RFQ #${req.params.id}.`);
    });
});

// 4. DELETE Draft Order (Transactional multi-step delete of items + order, only while Status = 'Draft')
function handleDeleteDraftOrder(req, res, returnEmptyRow) {
    const orderId = req.params.id;
    app.connection.getConnection((connErr, conn) => {
        if (connErr) return sendToastError(res, connErr);

        conn.beginTransaction((txErr) => {
            if (txErr) {
                conn.release();
                return sendToastError(res, txErr);
            }
            conn.execute("SELECT Status FROM ORDER_MVP WHERE OrderID = ? FOR UPDATE", [orderId], (sErr, rows) => {
                if (sErr || !rows || rows.length === 0) {
                    return conn.rollback(() => {
                        conn.release();
                        sendToastError(res, sErr || 'RFQ not found.');
                    });
                }
                if (rows[0].Status !== 'Draft') {
                    return conn.rollback(() => {
                        conn.release();
                        sendToastError(res, `RFQ #${orderId} is already '${rows[0].Status}' and cannot be deleted after sending to suppliers!`);
                    });
                }
                conn.execute("DELETE FROM ORDER_ITEM_MVP WHERE OrderID = ?", [orderId], (iErr) => {
                    if (iErr) {
                        return conn.rollback(() => {
                            conn.release();
                            sendToastError(res, iErr);
                        });
                    }
                    conn.execute("DELETE FROM ORDER_MVP WHERE OrderID = ? AND Status = 'Draft'", [orderId], (dErr) => {
                        if (dErr) {
                            return conn.rollback(() => {
                                conn.release();
                                sendToastError(res, dErr);
                            });
                        }
                        conn.commit((cErr) => {
                            conn.release();
                            if (cErr) return sendToastError(res, cErr);
                            if (returnEmptyRow) {
                                res.send(toastPartial(`Deleted Draft RFQ #${orderId}.`, 'warning'));
                            } else {
                                renderOrders(req, res, `Deleted Draft RFQ #${orderId}.`, 'warning');
                            }
                        });
                    });
                });
            });
        });
    });
}

app.delete('/:id', (req, res) => handleDeleteDraftOrder(req, res, true));
app.post('/delete/:id', (req, res) => handleDeleteDraftOrder(req, res, false));

// 5. SEND TO SUPPLIERS: Finalize RFQ -> Status 'Draft' to 'Pending' (locks Edit/Delete)
app.post('/send/:id', (req, res) => {
    const orderId = req.params.id;
    app.connection.execute("SELECT COUNT(*) AS cnt FROM ORDER_ITEM_MVP WHERE OrderID = ?", [orderId], (cErr, cntRows) => {
        if (cErr) return sendToastError(res, cErr);
        if (!cntRows || cntRows[0].cnt === 0) {
            return sendToastError(res, `Cannot send empty RFQ #${orderId}! Please add at least one material to Cart Items first.`);
        }
        const SQL = "UPDATE ORDER_MVP SET Status = 'Pending' WHERE OrderID = ? AND Status = 'Draft'";
        app.connection.execute(SQL, [orderId], (err, result) => {
            if (err) return sendToastError(res, err);
            if (result.affectedRows === 0) {
                return sendToastError(res, `RFQ #${orderId} was already sent.`);
            }
            renderOrders(req, res, `RFQ #${orderId} has been published to Suppliers! Edit and Delete are now locked.`);
        });
    });
});

// 6. STORY (d): Contractor accepts winning Quote -> Transactional ACID update (HTMX Lab Section 9.4)
app.post('/approve-quote/:quoteID/:orderID', (req, res) => {
    const { quoteID, orderID } = req.params;
    app.connection.getConnection((connErr, conn) => {
        if (connErr) return sendToastError(res, connErr);

        conn.beginTransaction((txErr) => {
            if (txErr) {
                conn.release();
                return sendToastError(res, txErr);
            }
            const verifySQL = `
                SELECT q.OrderID, q.Status AS QuoteStatus, o.Status AS OrderStatus
                FROM QUOTE_MVP q
                JOIN ORDER_MVP o ON q.OrderID = o.OrderID
                WHERE q.QuoteID = ? FOR UPDATE`;
            conn.execute(verifySQL, [quoteID], (vErr, vRows) => {
                if (vErr || !vRows || vRows.length === 0) {
                    return conn.rollback(() => { conn.release(); sendToastError(res, vErr || 'Quotation not found.'); });
                }
                const target = vRows[0];
                if (String(target.OrderID) !== String(orderID)) {
                    return conn.rollback(() => { conn.release(); sendToastError(res, 'Quotation does not belong to the specified Order.'); });
                }
                if (target.OrderStatus !== 'Pending' || target.QuoteStatus !== 'Pending') {
                    return conn.rollback(() => { conn.release(); sendToastError(res, `Order #${orderID} is already '${target.OrderStatus}' and cannot accept another bid.`); });
                }

                conn.execute("UPDATE QUOTE_MVP SET Status = 'Accepted' WHERE QuoteID = ?", [quoteID], (e1) => {
                    if (e1) {
                        return conn.rollback(() => { conn.release(); sendToastError(res, e1); });
                    }
                    conn.execute("UPDATE QUOTE_MVP SET Status = 'Rejected' WHERE OrderID = ? AND QuoteID <> ?", [orderID, quoteID], (e2) => {
                        if (e2) {
                            return conn.rollback(() => { conn.release(); sendToastError(res, e2); });
                        }
                        conn.execute("UPDATE ORDER_MVP SET Status = 'Approved' WHERE OrderID = ?", [orderID], (e3) => {
                            if (e3) {
                                return conn.rollback(() => { conn.release(); sendToastError(res, e3); });
                            }
                            conn.commit((cErr) => {
                                conn.release();
                                if (cErr) return sendToastError(res, cErr);
                                renderOrders(req, res, `Accepted Quotation #${quoteID}! Order #${orderID} is now Approved for supplier dispatch.`);
                            });
                        });
                    });
                });
            });
        });
    });
});

// 7. Inspect Itemized Quote Line Items (Phase 2 QUOTE_ITEM_PHASE2)
app.get('/quote-details/:quoteID', (req, res) => {
    const quoteSQL = `
        SELECT q.*, s.CompanyName AS SupplierName
        FROM QUOTE_MVP q
        LEFT JOIN COMPANY_MVP s ON q.SupplierID = s.CompanyID
        WHERE q.QuoteID = ?`;
    const itemsSQL = `
        SELECT qi.MaterialID, m.MaterialName, oi.Quantity,
               ROUND(m.BasePrice, 2) AS CatalogBasePrice,
               ROUND(qi.QuotedUnitPrice, 2) AS QuotedUnitPrice,
               ROUND(oi.Quantity * qi.QuotedUnitPrice, 2) AS QuotedLineTotal
        FROM QUOTE_ITEM_PHASE2 qi
        JOIN QUOTE_MVP q ON qi.QuoteID = q.QuoteID
        JOIN MATERIAL_MVP m ON qi.MaterialID = m.MaterialID
        LEFT JOIN ORDER_ITEM_MVP oi ON oi.OrderID = q.OrderID AND oi.MaterialID = qi.MaterialID
        WHERE qi.QuoteID = ?`;

    app.connection.execute(quoteSQL, [req.params.quoteID], (err, qRows) => {
        if (err || !qRows || qRows.length === 0) return sendToastError(res, err || 'Quotation not found.');
        app.connection.execute(itemsSQL, [req.params.quoteID], (err2, lineItems) => {
            if (err2) return sendToastError(res, err2);
            res.render('orders/quoteBreakdown', {
                quote: qRows[0],
                lineItems: lineItems || []
            });
        });
    });
});

// 8. Delivery Tracking & Quality Compliance Gate (D2 + Proposal §2/§3/§6): Verify CO/CQ before 'Shipped' -> 'Delivered'
app.post('/:id/confirm-delivery', (req, res) => {
    const orderId = req.params.id;
    app.connection.execute("SELECT Status, COCQCertRef FROM ORDER_MVP WHERE OrderID = ?", [orderId], (sErr, rows) => {
        if (sErr || !rows || rows.length === 0) return sendToastError(res, sErr || 'Order not found.');
        if (rows[0].Status !== 'Shipped') {
            return sendToastError(res, 'Only Shipped orders can be confirmed as Delivered.');
        }
        if (!rows[0].COCQCertRef) {
            return sendToastError(
                res,
                `Quality Compliance Gate Blocked: Order #${orderId} is missing CO/CQ Certificate! Click "Reject QC" to reject non-compliant delivery.`
            );
        }
        const SQL = "UPDATE ORDER_MVP SET Status = 'Delivered', QualityStatus = 'Verified', InspectionNotes = 'CO/CQ Verified & Accepted on Site' WHERE OrderID = ? AND Status = 'Shipped'";
        app.connection.execute(SQL, [orderId], (err) => {
            if (err) return sendToastError(res, err);
            renderOrders(req, res, `Order #${orderId} passed CO/CQ Inspection (${rows[0].COCQCertRef}) and confirmed as Delivered!`);
        });
    });
});

// 8b. Materials Engineer Rejects Substandard / Non-Compliant Delivery ('Shipped' -> 'Rejected', UML Materials Engineer)
app.post('/:id/reject-delivery', (req, res) => {
    const orderId = req.params.id;
    const reason = (req.body.InspectionNotes || 'Missing CO/CQ tensile test certificate or damaged batch').trim().slice(0, 240);
    const SQL = "UPDATE ORDER_MVP SET Status = 'Rejected', QualityStatus = 'Rejected', InspectionNotes = ? WHERE OrderID = ? AND Status = 'Shipped'";
    app.connection.execute(SQL, [reason, orderId], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) {
            return sendToastError(res, 'Only Shipped deliveries can be rejected at Incoming Quality Inspection.');
        }
        renderOrders(req, res, `Rejected non-compliant delivery for Order #${orderId} (${reason}).`, 'warning');
    });
});

// 9. Printable Official Purchase Order / RFQ Voucher (GET /orders/:id/po) — Pro Tier+
app.get('/:id/po', (req, res) => {
    if (!req.entitlements || !req.entitlements.canPrintPo) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Printable Official Purchase Order Voucher');
    }
    const orderId = req.params.id;
    const orderSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status,
               c.CompanyID AS ContractorID, c.CompanyName AS ContractorName,
               c.TaxCode AS ContractorTaxCode, c.Address AS ContractorAddress
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        WHERE o.OrderID = ?`;

    const quoteSQL = `
        SELECT q.QuoteID, ROUND(q.QuotedTotal, 2) AS QuotedTotal, q.Status,
               s.CompanyID AS SupplierID, s.CompanyName AS SupplierName,
               s.TaxCode AS SupplierTaxCode, s.Address AS SupplierAddress
        FROM QUOTE_MVP q
        LEFT JOIN COMPANY_MVP s ON q.SupplierID = s.CompanyID
        WHERE q.OrderID = ? AND q.Status = 'Accepted'
        LIMIT 1`;

    const backupSQL = `
        SELECT bp.PlanID, ROUND(bp.Fee, 2) AS Fee, bp.TriggerCondition, bp.Status,
               s.CompanyName AS BackupSupplierName
        FROM BACKUP_PLAN_FUTURE bp
        LEFT JOIN COMPANY_MVP s ON bp.BackupSupplierID = s.CompanyID
        WHERE bp.PrimaryOrderID = ?
        ORDER BY bp.PlanID DESC
        LIMIT 1`;

    app.connection.execute(orderSQL, [orderId], (err, oRows) => {
        if (err || !oRows || oRows.length === 0) {
            return res.status(404).send('Order / Purchase Order not found.');
        }
        const order = decorateOrder(oRows[0]);
        app.connection.execute(quoteSQL, [orderId], (qErr, qRows) => {
            const winningQuote = (!qErr && qRows && qRows[0]) ? qRows[0] : null;
            const quoteIdParam = winningQuote ? winningQuote.QuoteID : -1;
            const itemsSQL = `
                SELECT oi.MaterialID, m.MaterialName, oi.Quantity,
                       ROUND(COALESCE(qi.QuotedUnitPrice, oi.UnitPrice), 2) AS EffectiveUnitPrice,
                       ROUND(oi.Quantity * COALESCE(qi.QuotedUnitPrice, oi.UnitPrice), 2) AS LineTotal
                FROM ORDER_ITEM_MVP oi
                JOIN MATERIAL_MVP m ON oi.MaterialID = m.MaterialID
                LEFT JOIN QUOTE_ITEM_PHASE2 qi ON qi.QuoteID = ? AND qi.MaterialID = oi.MaterialID
                WHERE oi.OrderID = ?
                ORDER BY oi.MaterialID ASC`;

            app.connection.execute(itemsSQL, [quoteIdParam, orderId], (iErr, items) => {
                app.connection.execute(backupSQL, [orderId], (bErr, bRows) => {
                    const lineSum = (items || []).reduce((acc, it) => acc + (parseFloat(it.LineTotal) || 0), 0);
                    const finalTotal = winningQuote ? Number(winningQuote.QuotedTotal).toFixed(2) : lineSum.toFixed(2);
                    res.render('orders/purchaseOrder', {
                        order,
                        winningQuote,
                        backupPlan: (!bErr && bRows && bRows[0]) ? bRows[0] : null,
                        items: items || [],
                        finalTotal,
                        generatedAt: new Date().toISOString().slice(0, 10)
                    });
                });
            });
        });
    });
});

// ============================================================================
// CRUD: ORDER_ITEM_MVP (Cart & RFQ Materials inside 1 Order + HX-Trigger Sync)
// ============================================================================
function renderOrderItems(req, res, orderID, toastMsg = null, toastType = 'success') {
    const orderSQL = `
        SELECT o.*, c.CompanyName AS ContractorName
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        WHERE o.OrderID = ?`;
    const itemSQL = `
        SELECT oi.OrderID, oi.MaterialID, oi.Quantity,
               ROUND(oi.UnitPrice, 2) AS UnitPrice,
               ROUND(oi.Quantity * oi.UnitPrice, 2) AS SubTotal,
               m.MaterialName, s.CompanyName AS SupplierName
        FROM ORDER_ITEM_MVP oi
        JOIN MATERIAL_MVP m ON oi.MaterialID = m.MaterialID
        LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
        WHERE oi.OrderID = ?
        ORDER BY oi.MaterialID ASC`;

    app.connection.execute(orderSQL, [orderID], (err, orderData) => {
        if (err || !orderData || orderData.length === 0) {
            return renderOrders(req, res, 'Order not found.', 'danger');
        }
        app.connection.execute(itemSQL, [orderID], (err2, items) => {
            if (err2) return sendToastError(res, err2);
            const grandTotal = (items || []).reduce((acc, it) => acc + (parseFloat(it.SubTotal) || 0), 0).toFixed(2);
            const orderObj = decorateOrder({ ...orderData[0], EstimatedTotal: grandTotal });
            renderWithToast(res, 'orders/items', {
                authUser: getAuthUser(req),
                order: orderObj,
                items: items || [],
                grandTotal,
                hasItems: (items || []).length > 0
            }, toastMsg, toastType);
        });
    });
}

app.get('/:id/items', (req, res) => {
    renderOrderItems(req, res, req.params.id);
});

// Load missing materials not yet in ORDER_ITEM_MVP (HTMX Lab Section 8.4 HX-Trigger pattern)
app.get('/:id/missing-materials', (req, res) => {
    const orderID = req.params.id;
    const kw = req.query.q ? `%${req.query.q}%` : '%';
    const SQL = `
        SELECT m.MaterialID, m.MaterialName, ROUND(m.BasePrice, 2) AS BasePrice, s.CompanyName AS SupplierName
        FROM MATERIAL_MVP m
        LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
        WHERE m.MaterialName LIKE ?
          AND m.MaterialID NOT IN (SELECT MaterialID FROM ORDER_ITEM_MVP WHERE OrderID = ?)
        ORDER BY m.MaterialID DESC
        LIMIT 80`;

    app.connection.execute(SQL, [kw, orderID], (err, materials) => {
        if (err) return sendToastError(res, err);
        res.render('orders/missingMaterials', { materials: materials || [] });
    });
});

app.post('/:id/items/add', (req, res) => {
    const orderID = req.params.id;
    const materialID = req.body.MaterialID;
    const quantity = parseInt(req.body.Quantity, 10);

    if (!materialID || !quantity || quantity <= 0) {
        return sendToastError(res, 'Please select a material and enter a valid quantity (> 0).');
    }

    app.connection.execute("SELECT Status FROM ORDER_MVP WHERE OrderID = ?", [orderID], (oErr, oRows) => {
        if (oErr || !oRows || oRows.length === 0) return sendToastError(res, oErr || 'Order not found.');
        if (oRows[0].Status !== 'Draft') {
            return sendToastError(res, 'Cannot modify items: RFQ has already been sent to suppliers.');
        }

        app.connection.execute("SELECT BasePrice FROM MATERIAL_MVP WHERE MaterialID = ?", [materialID], (err, mat) => {
            if (err || !mat || mat.length === 0) return sendToastError(res, err || 'Material not found.');
            const price = mat[0].BasePrice || 0;
            const SQL = `
                INSERT INTO ORDER_ITEM_MVP (OrderID, MaterialID, Quantity, UnitPrice)
                VALUES (?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE Quantity = Quantity + VALUES(Quantity)`;
            app.connection.execute(SQL, [orderID, materialID, quantity, price], (insErr) => {
                if (insErr) return sendToastError(res, insErr);
                renderOrderItems(req, res, orderID, 'Added material to Draft RFQ cart.');
            });
        });
    });
});

// Update item quantity inline (PUT /orders/:id/items/:materialID)
app.put('/:id/items/:materialID', (req, res) => {
    const { id, materialID } = req.params;
    const qty = parseInt(req.body.Quantity, 10);
    if (!qty || qty <= 0) {
        return sendToastError(res, 'Quantity must be at least 1.');
    }
    const SQL = `
        UPDATE ORDER_ITEM_MVP oi
        JOIN ORDER_MVP o ON oi.OrderID = o.OrderID
        SET oi.Quantity = ?
        WHERE oi.OrderID = ? AND oi.MaterialID = ? AND o.Status = 'Draft'`;
    app.connection.execute(SQL, [qty, id, materialID], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) return sendToastError(res, 'Cannot update quantity on a locked RFQ.');
        renderOrderItems(req, res, id, 'Updated line-item quantity.');
    });
});

// Delete item from Draft RFQ + fire HX-Trigger: refresh-order-materials (HTMX Lab Section 8.4)
function handleDeleteOrderItem(req, res, swapRowOnly) {
    const { id, materialID } = req.params;
    const SQL = `
        DELETE oi FROM ORDER_ITEM_MVP oi
        JOIN ORDER_MVP o ON oi.OrderID = o.OrderID
        WHERE oi.OrderID = ? AND oi.MaterialID = ? AND o.Status = 'Draft'`;
    app.connection.execute(SQL, [id, materialID], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) {
            return sendToastError(res, 'Cannot remove item: RFQ is locked.');
        }
        if (swapRowOnly) {
            res.set('HX-Trigger', 'refresh-order-materials');
            app.connection.execute(
                "SELECT COALESCE(SUM(Quantity * UnitPrice), 0) AS total FROM ORDER_ITEM_MVP WHERE OrderID = ?",
                [id],
                (tErr, tRows) => {
                    const newTotal = (!tErr && tRows && tRows[0]) ? Number(tRows[0].total).toFixed(2) : '0.00';
                    const totalPartial = `<hx-partial hx-target="#order-grand-total" hx-swap="innerHTML">$${newTotal}</hx-partial>`;
                    res.send(totalPartial + toastPartial('Removed item from Draft RFQ. Dropdown refreshed!', 'warning'));
                }
            );
        } else {
            renderOrderItems(req, res, id, 'Removed item from Draft RFQ.', 'warning');
        }
    });
}

app.delete('/:id/items/:materialID', (req, res) => handleDeleteOrderItem(req, res, true));
app.post('/:id/items/delete/:materialID', (req, res) => handleDeleteOrderItem(req, res, false));

module.exports = app;

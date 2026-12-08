const express = require('express');
const app = express.Router();
const {
    toastPartial,
    sendToastError,
    sendUpgradeRequired,
    getAuthUser,
    renderWithToast
} = require('./dbHelper');

function renderSupplierWorkspace(req, res, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    const mineOnly = req.query.mine === '1' && authUser && authUser.isSupplier;

    const openOrdersSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName,
               (SELECT COUNT(*) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID) AS ItemCount,
               ROUND(COALESCE((SELECT SUM(oi.Quantity * oi.UnitPrice) FROM ORDER_ITEM_MVP oi WHERE oi.OrderID = o.OrderID), 0), 2) AS EstimatedTotal,
               (SELECT COUNT(*) FROM QUOTE_MVP q WHERE q.OrderID = o.OrderID) AS BidCount
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        WHERE o.Status = 'Pending'
        ORDER BY o.OrderID DESC
        LIMIT 25`;

    const quoteParams = [];
    const quoteWhere = mineOnly ? 'WHERE q.SupplierID = ?' : '';
    if (mineOnly) quoteParams.push(authUser.companyId);

    const quotesSQL = `
        SELECT q.QuoteID, q.OrderID, q.SupplierID,
               ROUND(q.QuotedTotal, 2) AS QuotedTotal, q.Status,
               s.CompanyName AS SupplierName,
               o.Status AS OrderStatus,
               c.CompanyName AS ContractorName,
               (SELECT COUNT(*) FROM QUOTE_ITEM_PHASE2 qi WHERE qi.QuoteID = q.QuoteID) AS LineItemCount
        FROM QUOTE_MVP q
        LEFT JOIN COMPANY_MVP s ON q.SupplierID = s.CompanyID
        LEFT JOIN ORDER_MVP o ON q.OrderID = o.OrderID
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        ${quoteWhere}
        ORDER BY q.QuoteID DESC
        LIMIT 30`;

    const fulfillmentParams = [];
    const fulfillmentWhere = mineOnly ? "AND q.SupplierID = ?" : "";
    if (mineOnly) fulfillmentParams.push(authUser.companyId);

    const fulfillmentSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status AS OrderStatus,
               o.COCQCertRef, o.QualityStatus, o.InspectionNotes,
               c.CompanyName AS ContractorName,
               s.CompanyName AS SupplierName,
               q.QuoteID, ROUND(q.QuotedTotal, 2) AS QuotedTotal
        FROM QUOTE_MVP q
        JOIN ORDER_MVP o ON q.OrderID = o.OrderID
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        LEFT JOIN COMPANY_MVP s ON q.SupplierID = s.CompanyID
        WHERE q.Status = 'Accepted' AND o.Status IN ('Approved', 'Shipped', 'Delivered', 'Rejected') ${fulfillmentWhere}
        ORDER BY o.OrderID DESC
        LIMIT 20`;

    const analyticsWhere = mineOnly ? 'WHERE SupplierID = ?' : '';
    const analyticsParams = mineOnly ? [authUser.companyId] : [];
    const analyticsSQL = `
        SELECT
            COUNT(*) AS totalBids,
            SUM(CASE WHEN Status = 'Accepted' THEN 1 ELSE 0 END) AS wonBids,
            ROUND(COALESCE(SUM(CASE WHEN Status = 'Accepted' THEN QuotedTotal ELSE 0 END), 0), 2) AS awardedRevenue
        FROM QUOTE_MVP
        ${analyticsWhere}`;

    app.connection.query(openOrdersSQL, (err, receivedOrders) => {
        if (err) return sendToastError(res, err);
        app.connection.query("SELECT CompanyID, CompanyName FROM COMPANY_MVP WHERE CompanyType='Supplier' AND CompanyID <> 999999999 ORDER BY CompanyID ASC LIMIT 100", (err2, suppliers) => {
            app.connection.execute(quotesSQL, quoteParams, (err3, rawQuotes) => {
                app.connection.execute(fulfillmentSQL, fulfillmentParams, (err4, awardedOrders) => {
                    app.connection.execute(analyticsSQL, analyticsParams, (err5, statRows) => {
                        const suppliersWithSelected = (suppliers || []).map((s) => ({
                            ...s,
                            isCurrentAuth: Boolean(authUser && authUser.isSupplier && authUser.companyId === s.CompanyID)
                        }));

                        const quotes = (rawQuotes || []).map((q) => ({
                            ...q,
                            isPending: q.Status === 'Pending' && q.OrderStatus === 'Pending',
                            isAccepted: q.Status === 'Accepted',
                            isRejected: q.Status === 'Rejected',
                            hasLineItems: q.LineItemCount > 0
                        }));

                        const fulfillments = (awardedOrders || []).map((f) => ({
                            ...f,
                            isApproved: f.OrderStatus === 'Approved',
                            isShipped: f.OrderStatus === 'Shipped',
                            isDelivered: f.OrderStatus === 'Delivered',
                            isRejected: f.OrderStatus === 'Rejected'
                        }));

                        const st = (!err5 && statRows && statRows[0]) ? statRows[0] : {};
                        const totalBids = Number(st.totalBids || 0);
                        const wonBids = Number(st.wonBids || 0);
                        const winRate = totalBids > 0 ? ((wonBids / totalBids) * 100).toFixed(1) : '0.0';
                        const analytics = {
                            openRfqCount: (receivedOrders || []).length,
                            totalBids,
                            wonBids,
                            winRate,
                            awardedRevenue: Number(st.awardedRevenue || 0).toFixed(2)
                        };

                        renderWithToast(res, 'supplier/index', {
                            authUser,
                            mineOnly,
                            analytics,
                            receivedOrders: receivedOrders || [],
                            suppliers: suppliersWithSelected,
                            quotes,
                            fulfillments
                        }, toastMsg, toastType);
                    });
                });
            });
        });
    });
}

// 1. READ Supplier Workspace (Story c & Delivery Dispatch)
app.get(['/', ''], (req, res) => {
    renderSupplierWorkspace(req, res);
});

// 2. Load Interactive Line-Item Quotation Builder for an Open RFQ (Phase 2 QUOTE_ITEM_PHASE2) — Pro Tier+
app.get('/rfq/:orderID/quote-form', (req, res) => {
    if (!req.entitlements || !req.entitlements.canItemizedQuote) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Itemized Line-Item Quotation Builder');
    }
    const authUser = getAuthUser(req);
    const orderID = req.params.orderID;

    const orderSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        WHERE o.OrderID = ?`;
    const itemsSQL = `
        SELECT oi.MaterialID, oi.Quantity, ROUND(oi.UnitPrice, 2) AS BasePrice,
               ROUND(oi.Quantity * oi.UnitPrice, 2) AS BaseSubtotal,
               m.MaterialName
        FROM ORDER_ITEM_MVP oi
        JOIN MATERIAL_MVP m ON oi.MaterialID = m.MaterialID
        WHERE oi.OrderID = ?
        ORDER BY oi.MaterialID ASC`;

    app.connection.execute(orderSQL, [orderID], (err, oRows) => {
        if (err || !oRows || oRows.length === 0) return sendToastError(res, err || 'RFQ not found.');
        app.connection.execute(itemsSQL, [orderID], (err2, items) => {
            if (err2) return sendToastError(res, err2);
            app.connection.query("SELECT CompanyID, CompanyName FROM COMPANY_MVP WHERE CompanyType='Supplier' AND CompanyID <> 999999999 ORDER BY CompanyID ASC LIMIT 100", (err3, suppliers) => {
                const suppliersWithSelected = (suppliers || []).map((s) => ({
                    ...s,
                    isCurrentAuth: Boolean(authUser && authUser.isSupplier && authUser.companyId === s.CompanyID)
                }));
                const defaultTotal = (items || []).reduce((acc, it) => acc + (parseFloat(it.BaseSubtotal) || 0), 0).toFixed(2);
                res.render('supplier/orderQuoteForm', {
                    order: oRows[0],
                    items: items || [],
                    suppliers: suppliersWithSelected,
                    defaultTotal
                });
            });
        });
    });
});

// 3a. CREATE Quick Lump-Sum Quote (Story c — with Open RFQ check & Duplicate-Bid Upsert safeguard)
app.post('/quote/add', (req, res) => {
    const authUser = getAuthUser(req);
    const orderId = req.body.OrderID;
    const supplierId = req.body.SupplierID || (authUser && authUser.isSupplier ? authUser.companyId : null);
    const quotedTotal = parseFloat(req.body.QuotedTotal);

    if (!orderId || !supplierId || isNaN(quotedTotal) || quotedTotal <= 0) {
        return sendToastError(res, 'Please select an Open RFQ, a Supplier company, and enter a valid Quoted Total (> 0).');
    }

    app.connection.execute("SELECT Status FROM ORDER_MVP WHERE OrderID = ?", [orderId], (oErr, oRows) => {
        if (oErr || !oRows || oRows.length === 0) return sendToastError(res, oErr || 'RFQ Order not found.');
        if (oRows[0].Status !== 'Pending') {
            return sendToastError(res, `Order #${orderId} is currently '${oRows[0].Status}' and is no longer accepting quotations.`);
        }

        app.connection.execute(
            "SELECT QuoteID FROM QUOTE_MVP WHERE OrderID = ? AND SupplierID = ? AND Status = 'Pending' LIMIT 1",
            [orderId, supplierId],
            (dupErr, dupRows) => {
                if (dupErr) return sendToastError(res, dupErr);
                if (dupRows && dupRows.length > 0) {
                    const existingId = dupRows[0].QuoteID;
                    app.connection.execute(
                        "UPDATE QUOTE_MVP SET QuotedTotal = ? WHERE QuoteID = ?",
                        [quotedTotal, existingId],
                        (uErr) => {
                            if (uErr) return sendToastError(res, uErr);
                            renderSupplierWorkspace(
                                req,
                                res,
                                `Revised existing Quotation #${existingId} to $${quotedTotal.toFixed(2)} for Order #${orderId}!`
                            );
                        }
                    );
                } else {
                    const SQL = "INSERT INTO QUOTE_MVP (OrderID, SupplierID, QuotedTotal, Status) VALUES (?, ?, ?, 'Pending')";
                    app.connection.execute(SQL, [orderId, supplierId, quotedTotal], (err, result) => {
                        if (err) return sendToastError(res, err);
                        renderSupplierWorkspace(req, res, `Submitted Quotation #${result.insertId} ($${quotedTotal.toFixed(2)}) for Order #${orderId}!`);
                    });
                }
            }
        );
    });
});

// 3b. CREATE Itemized Line-Item Quote inside MySQL Transaction (QUOTE_MVP + QUOTE_ITEM_PHASE2) — Pro Tier+
app.post('/quote/add-itemized', (req, res) => {
    if (!req.entitlements || !req.entitlements.canItemizedQuote) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Itemized Line-Item Quotation Submission');
    }
    const authUser = getAuthUser(req);
    const orderId = req.body.OrderID;
    const supplierId = req.body.SupplierID || (authUser && authUser.isSupplier ? authUser.companyId : null);

    if (!orderId || !supplierId) {
        return sendToastError(res, 'Please select your Supplier company to submit this itemized quotation.');
    }

    app.connection.execute(
        "SELECT MaterialID, Quantity, UnitPrice FROM ORDER_ITEM_MVP WHERE OrderID = ?",
        [orderId],
        (iErr, orderItems) => {
            if (iErr) return sendToastError(res, iErr);
            if (!orderItems || orderItems.length === 0) {
                return sendToastError(res, 'This RFQ has no material items to price.');
            }

            let computedTotal = 0;
            const lineInserts = [];
            for (const item of orderItems) {
                const fieldKey = `unitPrice_${item.MaterialID}`;
                let unitBid = parseFloat(req.body[fieldKey]);
                if (isNaN(unitBid) || unitBid <= 0) {
                    unitBid = parseFloat(item.UnitPrice) || 1;
                }
                computedTotal += unitBid * item.Quantity;
                lineInserts.push([item.MaterialID, unitBid]);
            }

            app.connection.getConnection((connErr, conn) => {
                if (connErr) return sendToastError(res, connErr);

                conn.beginTransaction((txErr) => {
                    if (txErr) {
                        conn.release();
                        return sendToastError(res, txErr);
                    }

                    conn.execute(
                        "INSERT INTO QUOTE_MVP (OrderID, SupplierID, QuotedTotal, Status) VALUES (?, ?, ?, 'Pending')",
                        [orderId, supplierId, computedTotal],
                        (qErr, qRes) => {
                            if (qErr) {
                                return conn.rollback(() => { conn.release(); sendToastError(res, qErr); });
                            }

                            const quoteId = qRes.insertId;
                            let idx = 0;
                            function insertNextLine() {
                                if (idx >= lineInserts.length) {
                                    return conn.commit((cErr) => {
                                        conn.release();
                                        if (cErr) return sendToastError(res, cErr);
                                        renderSupplierWorkspace(
                                            req,
                                            res,
                                            `Submitted Itemized Quotation #${quoteId} (${lineInserts.length} priced items, Total $${computedTotal.toFixed(2)}) for RFQ #${orderId}!`
                                        );
                                    });
                                }
                                const [matId, unitBid] = lineInserts[idx++];
                                conn.execute(
                                    "INSERT INTO QUOTE_ITEM_PHASE2 (QuoteID, MaterialID, QuotedUnitPrice) VALUES (?, ?, ?)",
                                    [quoteId, matId, unitBid],
                                    (lErr) => {
                                        if (lErr) {
                                            return conn.rollback(() => { conn.release(); sendToastError(res, lErr); });
                                        }
                                        insertNextLine();
                                    }
                                );
                            }
                            insertNextLine();
                        }
                    );
                });
            });
        }
    );
});

// 4. UPDATE Quote Price (HTMX PUT & fallback POST while Status = 'Pending')
function handleUpdateQuote(req, res) {
    const quoteId = req.params.id;
    const total = parseFloat(req.body.QuotedTotal);
    if (isNaN(total) || total <= 0) {
        return sendToastError(res, 'Quoted total must be greater than 0.');
    }
    const SQL = "UPDATE QUOTE_MVP SET QuotedTotal = ? WHERE QuoteID = ? AND Status = 'Pending'";
    app.connection.execute(SQL, [total, quoteId], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) {
            return sendToastError(res, 'Quotation is already finalized and cannot be modified.');
        }
        renderSupplierWorkspace(req, res, `Updated Quotation #${quoteId} to $${total.toFixed(2)}.`);
    });
}

app.put('/quote/:id', handleUpdateQuote);
app.post('/quote/edit/:id', handleUpdateQuote);

// 5. DELETE / Withdraw Quote (HTMX DELETE row swap & fallback POST while Status = 'Pending')
function handleDeleteQuote(req, res, swapEmptyRow) {
    const quoteId = req.params.id;
    app.connection.getConnection((connErr, conn) => {
        if (connErr) return sendToastError(res, connErr);

        conn.beginTransaction((txErr) => {
            if (txErr) {
                conn.release();
                return sendToastError(res, txErr);
            }
            conn.execute("DELETE FROM QUOTE_ITEM_PHASE2 WHERE QuoteID = ?", [quoteId], (e1) => {
                if (e1) {
                    return conn.rollback(() => { conn.release(); sendToastError(res, e1); });
                }
                conn.execute("DELETE FROM QUOTE_MVP WHERE QuoteID = ? AND Status = 'Pending'", [quoteId], (e2, result) => {
                    if (e2) {
                        return conn.rollback(() => { conn.release(); sendToastError(res, e2); });
                    }
                    if (result.affectedRows === 0) {
                        return conn.rollback(() => {
                            conn.release();
                            sendToastError(res, 'Only Pending quotations can be withdrawn.');
                        });
                    }
                    conn.commit((cErr) => {
                        conn.release();
                        if (cErr) return sendToastError(res, cErr);
                        if (swapEmptyRow) {
                            res.send(toastPartial(`Withdrew Quotation #${quoteId}.`, 'warning'));
                        } else {
                            renderSupplierWorkspace(req, res, `Withdrew Quotation #${quoteId}.`, 'warning');
                        }
                    });
                });
            });
        });
    });
}

app.delete('/quote/:id', (req, res) => handleDeleteQuote(req, res, true));
app.post('/quote/delete/:id', (req, res) => handleDeleteQuote(req, res, false));

// 6. Delivery Fulfillment (D2 + Proposal Quality Gate): Supplier dispatches shipment with CO/CQ Certificate ('Approved' -> 'Shipped')
app.post('/orders/:orderID/ship', (req, res) => {
    const orderID = req.params.orderID;
    const cocqRef = (req.body.COCQCertRef || '').trim().slice(0, 120) || null;
    const qcStatus = cocqRef ? 'CO/CQ Attached' : 'Missing CO/CQ';
    const SQL = "UPDATE ORDER_MVP SET Status = 'Shipped', COCQCertRef = ?, QualityStatus = ? WHERE OrderID = ? AND Status = 'Approved'";
    app.connection.execute(SQL, [cocqRef, qcStatus, orderID], (err, result) => {
        if (err) return sendToastError(res, err);
        if (result.affectedRows === 0) {
            return sendToastError(res, 'Order must be in Approved status to dispatch shipment.');
        }
        const certNote = cocqRef ? ` with CO/CQ Cert "${cocqRef}"` : ' (WARNING: No CO/CQ Cert attached — subject to QC Gate!)';
        renderSupplierWorkspace(req, res, `Dispatched shipment for Order #${orderID}${certNote}!`, cocqRef ? 'success' : 'warning');
    });
});

module.exports = app;

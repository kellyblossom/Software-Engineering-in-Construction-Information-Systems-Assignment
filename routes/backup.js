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

function decorateBackup(b) {
    const status = b.Status || 'Pending';
    return {
        ...b,
        Fee: b.Fee !== null && b.Fee !== undefined ? Number(b.Fee).toFixed(2) : '0.00',
        Status: status,
        isPending: status === 'Pending',
        isAccepted: status === 'Accepted',
        isDeclined: status === 'Declined'
    };
}

function fetchBackupRow(planId, callback) {
    const SQL = `
        SELECT bp.PlanID, bp.PrimaryOrderID, bp.BackupSupplierID,
               ROUND(bp.Fee, 2) AS Fee, bp.TriggerCondition, bp.Status,
               o.OrderDate, o.Status AS OrderStatus,
               c.CompanyName AS ContractorName,
               s.CompanyName AS BackupSupplierName
        FROM BACKUP_PLAN_FUTURE bp
        JOIN ORDER_MVP o ON bp.PrimaryOrderID = o.OrderID
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        LEFT JOIN COMPANY_MVP s ON bp.BackupSupplierID = s.CompanyID
        WHERE bp.PlanID = ?`;
    app.connection.execute(SQL, [planId], callback);
}

function renderBackupPage(req, res, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    const validStatuses = ['Pending', 'Accepted', 'Declined'];
    const statusFilter = validStatuses.includes(req.query.status) ? req.query.status : '';
    const preselectOrderId = parseInt(req.query.orderID, 10) || null;

    const whereParts = [];
    const params = [];
    if (statusFilter) {
        whereParts.push('bp.Status = ?');
        params.push(statusFilter);
    }
    if (req.query.mine === '1' && authUser) {
        if (authUser.isContractor) {
            whereParts.push('o.ContractorID = ?');
            params.push(authUser.companyId);
        } else if (authUser.isSupplier) {
            whereParts.push('bp.BackupSupplierID = ?');
            params.push(authUser.companyId);
        }
    }
    const whereSQL = whereParts.length > 0 ? 'WHERE ' + whereParts.join(' AND ') : '';

    const listSQL = `
        SELECT bp.PlanID, bp.PrimaryOrderID, bp.BackupSupplierID,
               ROUND(bp.Fee, 2) AS Fee, bp.TriggerCondition, bp.Status,
               o.OrderDate, o.Status AS OrderStatus,
               c.CompanyName AS ContractorName,
               s.CompanyName AS BackupSupplierName
        FROM BACKUP_PLAN_FUTURE bp
        JOIN ORDER_MVP o ON bp.PrimaryOrderID = o.OrderID
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        LEFT JOIN COMPANY_MVP s ON bp.BackupSupplierID = s.CompanyID
        ${whereSQL}
        ORDER BY bp.PlanID DESC
        LIMIT 40`;

    const ordersSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        ORDER BY FIELD(o.Status, 'Pending', 'Approved', 'Shipped', 'Delivered', 'Draft'), o.OrderID DESC
        LIMIT 40`;

    const suppliersSQL = `
        SELECT CompanyID, CompanyName
        FROM COMPANY_MVP
        WHERE CompanyType = 'Supplier' AND CompanyID <> 999999999
        ORDER BY CompanyID ASC
        LIMIT 100`;

    app.connection.execute(listSQL, params, (err, plans) => {
        if (err) return sendToastError(res, err);
        app.connection.query(ordersSQL, (err2, orders) => {
            app.connection.query(suppliersSQL, (err3, suppliers) => {
                const decoratedOrders = (orders || []).map((o) => ({
                    ...o,
                    isPreselected: preselectOrderId === o.OrderID
                }));
                const activeStatus = statusFilter || 'All';
                renderWithToast(res, 'backup/index', {
                    authUser,
                    mineOnly: req.query.mine === '1',
                    activeStatus,
                    filterAll: activeStatus === 'All',
                    filterPending: activeStatus === 'Pending',
                    filterAccepted: activeStatus === 'Accepted',
                    filterDeclined: activeStatus === 'Declined',
                    plans: (plans || []).map(decorateBackup),
                    orders: decoratedOrders,
                    suppliers: suppliers || []
                }, toastMsg, toastType);
            });
        });
    });
}

// 1. READ Supply Chain Backup Plans & Supplier Requests (Sitemap BC6 & BS5)
app.get(['/', ''], (req, res) => {
    renderBackupPage(req, res);
});

// 2. CREATE Backup Plan Contingency Request (BC6) — Enterprise Only
app.post('/add', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBackup) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Supply Chain Backup Contingency Plans');
    }
    const primaryOrderId = parseInt(req.body.PrimaryOrderID, 10);
    const backupSupplierId = parseInt(req.body.BackupSupplierID, 10);
    const fee = parseFloat(req.body.Fee);
    const triggerCondition = (req.body.TriggerCondition || '').trim();

    if (!primaryOrderId || !backupSupplierId || isNaN(fee) || fee < 0 || !triggerCondition) {
        return sendToastError(res, 'Please select Primary Order, Backup Supplier, Contingency Fee (>= 0), and Trigger Condition.');
    }

    const SQL = `
        INSERT INTO BACKUP_PLAN_FUTURE (PrimaryOrderID, BackupSupplierID, Fee, TriggerCondition, Status)
        VALUES (?, ?, ?, ?, 'Pending')`;
    doSQL(app.connection, SQL, [primaryOrderId, backupSupplierId, fee, triggerCondition], res, (result) => {
        fetchBackupRow(result.insertId, (fErr, rows) => {
            if (fErr || !rows || rows.length === 0) return sendToastError(res, fErr || 'Failed to load created backup plan.');
            renderWithToast(
                res,
                'backup/row',
                decorateBackup(rows[0]),
                `Created Supply Chain Backup Plan #${result.insertId} for Order #${primaryOrderId}!`
            );
        });
    });
});

// 3a. GET Inline Edit Form for Backup Plan (HTMX Lab Section 6.4) — Enterprise Only
app.get('/edit/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBackup) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Edit Backup Contingency Plans');
    }
    fetchBackupRow(req.params.id, (err, rows) => {
        if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Backup Plan not found.');
        res.render('backup/edit', decorateBackup(rows[0]));
    });
});

// 3b. PUT Update Backup Plan Fee & Trigger Condition Inline — Enterprise Only
app.put('/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBackup) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Update Backup Contingency Plans');
    }
    const id = req.params.id;
    if (req.body.action === 'cancel') {
        return fetchBackupRow(id, (err, rows) => {
            if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Backup Plan not found.');
            res.render('backup/row', decorateBackup(rows[0]));
        });
    }

    const fee = parseFloat(req.body.Fee);
    const triggerCondition = (req.body.TriggerCondition || '').trim();
    if (isNaN(fee) || fee < 0 || !triggerCondition) {
        return sendToastError(res, 'Valid Standby Fee (>= 0) and Trigger Condition are required.');
    }

    doSQL(
        app.connection,
        "UPDATE BACKUP_PLAN_FUTURE SET Fee = ?, TriggerCondition = ? WHERE PlanID = ?",
        [fee, triggerCondition, id],
        res,
        () => {
            fetchBackupRow(id, (err, rows) => {
                if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Backup Plan not found.');
                renderWithToast(res, 'backup/row', decorateBackup(rows[0]), `Updated Backup Plan #${id}!`);
            });
        }
    );
});

// 4. POST Supplier Accept / Decline Backup Contingency Request (BS5) — Enterprise Only
app.post('/:id/status', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBackup) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Accept or Decline Backup Contingency Requests');
    }
    const id = req.params.id;
    const nextStatus = req.body.Status === 'Accepted' ? 'Accepted' : 'Declined';
    doSQL(
        app.connection,
        "UPDATE BACKUP_PLAN_FUTURE SET Status = ? WHERE PlanID = ?",
        [nextStatus, id],
        res,
        () => {
            fetchBackupRow(id, (err, rows) => {
                if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Backup Plan not found.');
                const tone = nextStatus === 'Accepted' ? 'success' : 'warning';
                renderWithToast(
                    res,
                    'backup/row',
                    decorateBackup(rows[0]),
                    `Backup Contingency Plan #${id} marked as ${nextStatus}!`,
                    tone
                );
            });
        }
    );
});

// 5. DELETE Backup Plan via hx-delete — Enterprise Only
app.delete('/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBackup) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Delete Backup Contingency Plans');
    }
    const id = req.params.id;
    doSQL(app.connection, "DELETE FROM BACKUP_PLAN_FUTURE WHERE PlanID = ?", [id], res, () => {
        res.send(toastPartial(`Removed Backup Contingency Plan #${id}.`, 'warning'));
    });
});

module.exports = app;

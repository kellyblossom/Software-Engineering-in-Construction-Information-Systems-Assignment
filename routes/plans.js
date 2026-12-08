const express = require('express');
const app = express.Router();
const {
    toastPartial,
    sendToastError,
    doSQL,
    getAuthUser,
    buildEntitlementsFromPlan,
    loadEntitlements,
    renderWithToast
} = require('./dbHelper');

function renderPlansPage(req, res, toastMsg = null, toastType = 'success', extraPartials = '') {
    const authUser = getAuthUser(req);
    const plansSQL = `
        SELECT p.PlanID, p.PlanName, p.BillingCycle, p.MaxProjects, p.MaxSuppliers,
               ROUND(p.FeeAmount, 2) AS FeeAmount,
               (SELECT COUNT(*) FROM COMPANY_MVP c WHERE c.PlanID = p.PlanID) AS SubscriberCount
        FROM SUBSCRIPTION_PLAN_PHASE2 p
        ORDER BY p.FeeAmount ASC, p.PlanID ASC`;

    const companiesSQL = `
        SELECT CompanyID, CompanyName, CompanyType, PlanID
        FROM COMPANY_MVP
        WHERE CompanyID <> 999999999
        ORDER BY CompanyID ASC LIMIT 100`;

    doSQL(app.connection, plansSQL, [], res, (plans) => {
        app.connection.query(companiesSQL, (cErr, companies) => {
            let currentCompany = null;
            if (authUser && authUser.companyId) {
                currentCompany = (companies || []).find((c) => c.CompanyID === authUser.companyId) || null;
            }
            const activePlanId = currentCompany ? currentCompany.PlanID : null;

            const decoratedPlans = (plans || []).map((p) => {
                const feat = buildEntitlementsFromPlan(p, true);
                return {
                    ...p,
                    isCurrentPlan: Boolean((activePlanId && activePlanId === p.PlanID) || (!activePlanId && authUser && feat.isFreemium)),
                    isUnlimitedProjects: p.MaxProjects === null,
                    isUnlimitedSuppliers: p.MaxSuppliers === null,
                    isFree: parseFloat(p.FeeAmount) === 0,
                    feat
                };
            });

            const companiesList = (companies || []).map((c) => ({
                ...c,
                isCurrentAuth: Boolean(authUser && authUser.companyId === c.CompanyID)
            }));

            const totalSubscribers = decoratedPlans.reduce((sum, p) => sum + Number(p.SubscriberCount || 0), 0);
            const projectedBilling = decoratedPlans.reduce(
                (sum, p) => sum + (Number(p.SubscriberCount || 0) * (parseFloat(p.FeeAmount) || 0)),
                0
            ).toFixed(2);

            renderWithToast(res, 'plans/index', {
                authUser,
                entitlements: req.entitlements,
                currentCompany,
                totalSubscribers,
                projectedBilling,
                plans: decoratedPlans,
                companies: companiesList
            }, toastMsg, toastType, extraPartials);
        });
    });
}

// 1. READ Pricing & Subscription Plans (Sitemap P, P1..P3, BC8, BS6)
app.get(['/', ''], (req, res) => {
    renderPlansPage(req, res);
});

// 1b. Export SaaS Subscription Billing Summary CSV (GET /plans/export.csv)
app.get('/export.csv', (req, res) => {
    const csvSQL = `
        SELECT p.PlanID, p.PlanName, p.BillingCycle, ROUND(p.FeeAmount, 2) AS FeeAmount,
               (SELECT COUNT(*) FROM COMPANY_MVP c WHERE c.PlanID = p.PlanID) AS ActiveSubscribers
        FROM SUBSCRIPTION_PLAN_PHASE2 p
        ORDER BY p.PlanID ASC`;
    app.connection.query(csvSQL, (err, rows) => {
        if (err) return res.status(500).send('Failed to export subscription plans CSV.');
        const esc = (v) => `"${String(v !== null && v !== undefined ? v : '').replace(/"/g, '""')}"`;
        const lines = ['PlanID,PlanName,BillingCycle,FeeAmount,ActiveSubscribers'];
        (rows || []).forEach((r) => {
            lines.push([r.PlanID, r.PlanName, r.BillingCycle, r.FeeAmount, r.ActiveSubscribers].map(esc).join(','));
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="buildsync-subscription-plans.csv"');
        res.send(lines.join('\r\n'));
    });
});

// 2. SUBSCRIBE / UPGRADE Company Plan (Updates COMPANY_MVP.PlanID & Dates)
app.post('/subscribe/:planID', (req, res) => {
    const authUser = getAuthUser(req);
    const planId = req.params.planID;
    const companyId = req.body.CompanyID || (authUser ? authUser.companyId : null);

    if (!companyId) {
        return sendToastError(res, 'Please sign in or select a company to subscribe to a plan.');
    }

    const SQL = `
        UPDATE COMPANY_MVP
        SET PlanID = ?, SubscriptionStartDate = CURDATE(), TrialEndDate = DATE_ADD(CURDATE(), INTERVAL 365 DAY)
        WHERE CompanyID = ?`;
    doSQL(app.connection, SQL, [planId, companyId], res, () => {
        loadEntitlements(app.connection, req, (freshEnt) => {
            req.entitlements = freshEnt;
            res.locals.entitlements = freshEnt;
            const unlockedLabel = freshEnt.isEnterprise
                ? 'Enterprise unlocked: Unlimited RFQs, Backup Contingency, Tenders Publishing, CSV Exports & Printable PO!'
                : (freshEnt.isProOrAbove
                    ? 'Pro Tier unlocked: CSV Exports, Printable PO, Itemized Quotes & Sponsored Banner Ads!'
                    : 'Switched to Freemium plan (Core RFQ & Bidding features active).');

            res.app.render('auth/headerBadge', { authUser, entitlements: freshEnt }, (bErr, badgeHtml) => {
                const headerPartial = !bErr && badgeHtml
                    ? `<hx-partial hx-target="#auth-header-slot" hx-swap="innerHTML">${badgeHtml}</hx-partial>`
                    : '';
                renderPlansPage(req, res, unlockedLabel, 'success', headerPartial);
            });
        });
    });
});

// 3. CREATE New Subscription Plan Tier (Admin CRUD on SUBSCRIPTION_PLAN_PHASE2)
app.post('/add', (req, res) => {
    const name = (req.body.PlanName || '').trim();
    const cycle = (req.body.BillingCycle || 'Monthly').trim();
    const maxProj = req.body.MaxProjects !== '' ? parseInt(req.body.MaxProjects, 10) : null;
    const maxSup = req.body.MaxSuppliers !== '' ? parseInt(req.body.MaxSuppliers, 10) : null;
    const fee = parseFloat(req.body.FeeAmount) || 0;

    if (!name) {
        return sendToastError(res, 'Plan Name is required.');
    }

    const SQL = `
        INSERT INTO SUBSCRIPTION_PLAN_PHASE2 (PlanName, BillingCycle, MaxProjects, MaxSuppliers, FeeAmount)
        VALUES (?, ?, ?, ?, ?)`;
    doSQL(app.connection, SQL, [name, cycle, maxProj, maxSup, fee], res, (result) => {
        renderPlansPage(req, res, `Created SaaS Plan "${name}" (#${result.insertId})!`);
    });
});

// 4. UPDATE Subscription Plan Price & Limits (HTMX PUT)
app.put('/:id', (req, res) => {
    const id = req.params.id;
    const name = (req.body.PlanName || '').trim();
    const cycle = (req.body.BillingCycle || 'Monthly').trim();
    const fee = parseFloat(req.body.FeeAmount);

    if (!name || isNaN(fee) || fee < 0) {
        return sendToastError(res, 'Valid Plan Name and Fee Amount (>= 0) are required.');
    }

    const SQL = "UPDATE SUBSCRIPTION_PLAN_PHASE2 SET PlanName = ?, BillingCycle = ?, FeeAmount = ? WHERE PlanID = ?";
    doSQL(app.connection, SQL, [name, cycle, fee, id], res, () => {
        renderPlansPage(req, res, `Updated SaaS Plan #${id} ("${name}")!`);
    });
});

// 5. DELETE Subscription Plan (HTMX DELETE with FK protection)
app.delete('/:id', (req, res) => {
    const id = req.params.id;
    const SQL = "DELETE FROM SUBSCRIPTION_PLAN_PHASE2 WHERE PlanID = ?";
    doSQL(app.connection, SQL, [id], res, () => {
        res.send(toastPartial(`Deleted SaaS Plan #${id}.`, 'warning'));
    });
});

module.exports = app;

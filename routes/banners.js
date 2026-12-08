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

function decorateBanner(b) {
    const today = new Date().toISOString().slice(0, 10);
    const start = b.StartDate || today;
    const end = b.EndDate || today;
    const isActive = start <= today && end >= today;
    return {
        ...b,
        ImageURL: b.ImageURL || '/images/supplier-partners.svg',
        isActive
    };
}

function fetchBannerRow(adId, callback) {
    const SQL = `
        SELECT b.AdID, b.SupplierID, b.AdTitle, b.ImageURL, b.StartDate, b.EndDate,
               s.CompanyName AS SupplierName
        FROM BANNER_AD_FUTURE b
        LEFT JOIN COMPANY_MVP s ON b.SupplierID = s.CompanyID
        WHERE b.AdID = ?`;
    app.connection.execute(SQL, [adId], callback);
}

function renderBannersPage(req, res, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    const activeOnly = req.query.active === '1';
    const whereSQL = activeOnly ? 'WHERE (b.StartDate IS NULL OR b.StartDate <= CURDATE()) AND (b.EndDate IS NULL OR b.EndDate >= CURDATE())' : '';

    const listSQL = `
        SELECT b.AdID, b.SupplierID, b.AdTitle, b.ImageURL, b.StartDate, b.EndDate,
               s.CompanyName AS SupplierName
        FROM BANNER_AD_FUTURE b
        LEFT JOIN COMPANY_MVP s ON b.SupplierID = s.CompanyID
        ${whereSQL}
        ORDER BY b.AdID DESC
        LIMIT 40`;

    const suppliersSQL = `
        SELECT CompanyID, CompanyName
        FROM COMPANY_MVP
        WHERE CompanyType = 'Supplier' AND CompanyID <> 999999999
        ORDER BY CompanyID ASC
        LIMIT 100`;

    app.connection.query(listSQL, (err, banners) => {
        if (err) return sendToastError(res, err);
        app.connection.query(suppliersSQL, (err2, suppliers) => {
            const today = new Date().toISOString().slice(0, 10);
            const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
            const sups = (suppliers || []).map((s) => ({
                ...s,
                isCurrentAuth: Boolean(authUser && authUser.isSupplier && authUser.companyId === s.CompanyID)
            }));
            renderWithToast(res, 'banners/index', {
                authUser,
                activeOnly,
                today,
                nextMonth,
                banners: (banners || []).map(decorateBanner),
                suppliers: sups
            }, toastMsg, toastType);
        });
    });
}

// 1. READ Sponsored Supplier Banner Campaigns (Sitemap C1)
app.get(['/', ''], (req, res) => {
    renderBannersPage(req, res);
});

// 2. CREATE Sponsored Supplier Banner Campaign (POST /banners/add) — Pro Tier+
app.post('/add', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBanners) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Launch Sponsored Supplier Banner Campaigns');
    }
    const authUser = getAuthUser(req);
    const supplierId = parseInt(req.body.SupplierID, 10) || (authUser && authUser.isSupplier ? authUser.companyId : null);
    const adTitle = (req.body.AdTitle || '').trim();
    const imageUrl = (req.body.ImageURL || '/images/supplier-partners.svg').trim();
    const startDate = req.body.StartDate || new Date().toISOString().slice(0, 10);
    const endDate = req.body.EndDate || startDate;

    if (!supplierId || !adTitle) {
        return sendToastError(res, 'Please select a Sponsor Supplier and enter a Campaign Headline.');
    }
    if (endDate < startDate) {
        return sendToastError(res, 'Campaign End Date cannot be earlier than Start Date.');
    }

    const SQL = "INSERT INTO BANNER_AD_FUTURE (SupplierID, AdTitle, ImageURL, StartDate, EndDate) VALUES (?, ?, ?, ?, ?)";
    doSQL(app.connection, SQL, [supplierId, adTitle, imageUrl, startDate, endDate], res, (result) => {
        fetchBannerRow(result.insertId, (err, rows) => {
            if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Failed to load created campaign.');
            renderWithToast(
                res,
                'banners/row',
                decorateBanner(rows[0]),
                `Launched Sponsored Banner Campaign #${result.insertId} ("${adTitle}")!`
            );
        });
    });
});

// 3a. GET Inline Edit Form for Banner Campaign (HTMX Lab Section 6.4) — Pro Tier+
app.get('/edit/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBanners) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Edit Sponsored Supplier Banner Campaigns');
    }
    fetchBannerRow(req.params.id, (err, rows) => {
        if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Banner campaign not found.');
        res.render('banners/edit', decorateBanner(rows[0]));
    });
});

// 3b. PUT Update Banner Campaign Inline — Pro Tier+
app.put('/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBanners) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Update Sponsored Supplier Banner Campaigns');
    }
    const id = req.params.id;
    const renderSavedRow = (toastMsg = null) => {
        fetchBannerRow(id, (err, rows) => {
            if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Banner campaign not found.');
            renderWithToast(res, 'banners/row', decorateBanner(rows[0]), toastMsg);
        });
    };

    if (req.body.action === 'cancel') {
        return renderSavedRow(null);
    }

    const adTitle = (req.body.AdTitle || '').trim();
    const imageUrl = (req.body.ImageURL || '/images/supplier-partners.svg').trim();
    const startDate = req.body.StartDate || new Date().toISOString().slice(0, 10);
    const endDate = req.body.EndDate || startDate;

    if (!adTitle) {
        return sendToastError(res, 'Campaign Headline cannot be empty.');
    }
    if (endDate < startDate) {
        return sendToastError(res, 'Campaign End Date cannot be earlier than Start Date.');
    }

    doSQL(
        app.connection,
        "UPDATE BANNER_AD_FUTURE SET AdTitle = ?, ImageURL = ?, StartDate = ?, EndDate = ? WHERE AdID = ?",
        [adTitle, imageUrl, startDate, endDate, id],
        res,
        () => renderSavedRow(`Updated Sponsored Banner Campaign #${id}!`)
    );
});

// 4. DELETE Banner Campaign via hx-delete — Pro Tier+
app.delete('/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageBanners) {
        return sendUpgradeRequired(req, res, 'Pro Tier', 'Remove Sponsored Supplier Banner Campaigns');
    }
    const id = req.params.id;
    doSQL(app.connection, "DELETE FROM BANNER_AD_FUTURE WHERE AdID = ?", [id], res, () => {
        res.send(toastPartial(`Removed Sponsored Banner Campaign #${id}.`, 'warning'));
    });
});

module.exports = app;

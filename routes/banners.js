const express = require('express');
const app = express.Router();
const {
    sendToastError,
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

module.exports = app;

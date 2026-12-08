const express = require('express');
const db = require('mysql2');
const cookieParser = require('cookie-parser');
const { engine } = require('express-handlebars');

const configs = require('./config');
const { getAuthUser, ensureSchema, loadEntitlements } = require('./routes/dbHelper');

const app = express();

app.engine('hbs', engine({
    extname: '.hbs',
    defaultLayout: false,
    partialsDir: 'views'
}));
app.set('view engine', 'hbs');
app.set('views', './views');

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use((req, res, next) => {
    if (!req.body) req.body = {};
    next();
});
app.use(cookieParser(configs.cookieSecret));
app.use(express.static("public"));
app.use(express.static("node_modules/htmx.org/dist"));
app.use(express.static("node_modules/bootstrap/dist/css"));
app.use(express.static("node_modules/bootstrap/dist/js"));
app.use(express.static("node_modules/bootstrap-icons/font"));

// Use MySQL Connection Pool for resilient HTMX concurrent requests (HTMX Lab Section 9.4)
const connection = db.createPool(configs.db);

// Attach active company's SaaS Subscription Entitlements to req & res.locals for all routes and views
app.use((req, res, next) => {
    loadEntitlements(connection, req, (entitlements) => {
        req.entitlements = entitlements;
        res.locals.entitlements = entitlements;
        next();
    });
});

connection.query('SELECT 1', (err) => {
    if (err) {
        console.log("Error connecting to database: ", err);
        process.exit(1);
    } else {
        console.log("Connected to BuildSync database pool!");
        ensureSchema(connection, () => {
            console.log("BuildSync Assignment 5 schema & seed verified.");
        });
    }
});

function decorateOrderFlags(orders) {
    return (orders || []).map((o) => ({
        ...o,
        isDraft: o.Status === 'Draft',
        isPending: o.Status === 'Pending',
        isApproved: o.Status === 'Approved',
        isShipped: o.Status === 'Shipped',
        isDelivered: o.Status === 'Delivered',
        isRejected: o.Status === 'Rejected'
    }));
}

function loadDashboardViewData(req, callback) {
    const validStatuses = ['Draft', 'Pending', 'Approved', 'Shipped', 'Delivered', 'Rejected'];
    const statusFilter = validStatuses.includes(req.query.status) ? req.query.status : '';

    const statsSQL = `
        SELECT
            (SELECT COUNT(*) FROM MATERIAL_MVP) AS totalMaterials,
            (SELECT COUNT(*) FROM ORDER_MVP) AS totalOrders,
            (SELECT COUNT(*) FROM ORDER_MVP WHERE Status = 'Pending') AS openRfqs,
            (SELECT COUNT(*) FROM QUOTE_MVP) AS totalQuotes,
            (SELECT COUNT(*) FROM COMPANY_MVP WHERE CompanyID <> 999999999) AS totalCompanies,
            COALESCE((SELECT SUM(QuotedTotal) FROM QUOTE_MVP WHERE Status = 'Accepted'), 0) AS contractedValue`;

    const whereClause = statusFilter ? 'WHERE o.Status = ?' : '';
    const params = statusFilter ? [statusFilter] : [];
    const trackingSQL = `
        SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName,
               (SELECT COUNT(*) FROM QUOTE_MVP q WHERE q.OrderID = o.OrderID) AS QuoteCount,
               (SELECT s.CompanyName FROM QUOTE_MVP q2 JOIN COMPANY_MVP s ON q2.SupplierID = s.CompanyID
                WHERE q2.OrderID = o.OrderID AND q2.Status = 'Accepted' LIMIT 1) AS WinningSupplier,
               (SELECT ROUND(q3.QuotedTotal, 2) FROM QUOTE_MVP q3
                WHERE q3.OrderID = o.OrderID AND q3.Status = 'Accepted' LIMIT 1) AS AcceptedTotal
        FROM ORDER_MVP o
        LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
        ${whereClause}
        ORDER BY o.OrderID DESC LIMIT 15`;

    connection.query(statsSQL, (err, stats) => {
        connection.execute(trackingSQL, params, (err2, orders) => {
            const flashSQL = `
                SELECT m.MaterialID, m.MaterialName, ROUND(m.BasePrice, 2) AS BasePrice,
                       COALESCE(c.CategoryName, 'General') AS CategoryName,
                       COALESCE(s.CompanyName, 'Verified Supplier') AS SupplierName
                FROM MATERIAL_MVP m
                LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
                LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
                WHERE m.BasePrice > 0
                ORDER BY m.BasePrice ASC
                LIMIT 4`;
            const newsSQL = `
                SELECT ArticleID, Title, PublishDate, ArticleType
                FROM ANNOUNCEMENT_FUTURE
                ORDER BY PublishDate DESC, ArticleID DESC
                LIMIT 3`;
            const bannerSQL = `
                SELECT b.AdID, b.SupplierID, b.AdTitle, b.ImageURL, b.EndDate,
                       s.CompanyName AS SupplierName
                FROM BANNER_AD_FUTURE b
                LEFT JOIN COMPANY_MVP s ON b.SupplierID = s.CompanyID
                WHERE (b.StartDate IS NULL OR b.StartDate <= CURDATE())
                  AND (b.EndDate IS NULL OR b.EndDate >= CURDATE())
                ORDER BY b.AdID DESC
                LIMIT 2`;

            connection.query(flashSQL, (err3, flashDeals) => {
                connection.query(newsSQL, (err4, rawNews) => {
                    connection.query(bannerSQL, (err5, activeBanners) => {
                        const announcements = (rawNews || []).map((n) => ({
                            ...n,
                            isTender: n.ArticleType === 'Tender',
                            isSystem: n.ArticleType === 'System'
                        }));
                        const activeStatus = statusFilter || 'All';
                        callback({
                            title: 'Build-Sync Procurement Platform',
                            authUser: getAuthUser(req),
                            activeStatus,
                            filterAll: activeStatus === 'All',
                            filterDraft: activeStatus === 'Draft',
                            filterPending: activeStatus === 'Pending',
                            filterApproved: activeStatus === 'Approved',
                            filterShipped: activeStatus === 'Shipped',
                            filterDelivered: activeStatus === 'Delivered',
                            stats: stats && stats[0] ? stats[0] : {},
                            orders: decorateOrderFlags(orders),
                            flashDeals: flashDeals || [],
                            announcements,
                            banners: activeBanners || []
                        });
                    });
                });
            });
        });
    });
}

// Route Main page & Project Manager Dashboard (D3, D2 on Sitemap)
app.get(['/', '/dashboard'], (req, res) => {
    loadDashboardViewData(req, (viewData) => {
        if (req.get("HX-Request") && !req.get("HX-History-Restore-Request")) {
            res.render('dashboard', viewData);
        } else {
            res.render('index', viewData);
        }
    });
});

app.get('/favicon.ico', (req, res) => res.status(204).end());

// Wildcard Route for Full-Page Reload & Browser Back/Forward History Restore (HTMX Lab Section 5 & 9.2)
app.get(/.*/, (req, res, next) => {
    const isDirectExportOrPrint = req.path.endsWith('.csv') || /^\/orders\/\d+\/po$/.test(req.path);
    if (isDirectExportOrPrint || (req.get("HX-Request") && !req.get("HX-History-Restore-Request"))) {
        next();
    } else {
        res.render('index', {
            title: 'Build-Sync Procurement Platform',
            authUser: getAuthUser(req),
            where: req.url
        });
    }
});

// Routers following Sitemap
const auth = require('./routes/auth');
auth.connection = connection;
app.use('/auth', auth);

const categories = require('./routes/categories');
categories.connection = connection;
app.use('/categories', categories);

const materials = require('./routes/materials');
materials.connection = connection;
app.use('/materials', materials);

const orders = require('./routes/orders');
orders.connection = connection;
app.use('/orders', orders);

const supplier = require('./routes/supplier');
supplier.connection = connection;
app.use('/supplier', supplier);

const companies = require('./routes/companies');
companies.connection = connection;
app.use('/companies', companies);

const plans = require('./routes/plans');
plans.connection = connection;
app.use('/plans', plans);

const backup = require('./routes/backup');
backup.connection = connection;
app.use('/backup', backup);

const announcements = require('./routes/announcements');
announcements.connection = connection;
app.use('/announcements', announcements);

const banners = require('./routes/banners');
banners.connection = connection;
app.use('/banners', banners);

const schedule = require('./routes/schedule');
schedule.connection = connection;
app.use('/schedule', schedule);

app.listen(configs.port, function () {
    console.log(`Build-Sync Web Server listening on port ${configs.port}!`);
});

const express = require('express');
const app = express.Router();
const {
    buildToastBox,
    sendToastError,
    getAuthUser,
    buildEntitlementsFromPlan,
    renderWithToast
} = require('./dbHelper');

const COOKIE_OPTIONS = {
    signed: true,
    maxAge: 3600000, // 60 minutes
    httpOnly: true,
    path: '/'
};

const COOKIE_KEYS = ['loggedIn', 'userId', 'companyId', 'companyName', 'companyType', 'email', 'role'];

function setAuthCookies(res, account) {
    res.cookie('loggedIn', 'true', COOKIE_OPTIONS);
    res.cookie('userId', String(account.UserID), COOKIE_OPTIONS);
    res.cookie('companyId', String(account.CompanyID), COOKIE_OPTIONS);
    res.cookie('companyName', account.CompanyName, COOKIE_OPTIONS);
    res.cookie('companyType', account.CompanyType, COOKIE_OPTIONS);
    res.cookie('email', account.Email, COOKIE_OPTIONS);
    res.cookie('role', account.Role || 'Admin', COOKIE_OPTIONS);
}

function clearAuthCookies(res) {
    COOKIE_KEYS.forEach((key) => res.clearCookie(key, { path: '/' }));
}

function buildHeaderAuthPartial(res, authUser, entitlements, done) {
    res.app.render('auth/headerBadge', { authUser, entitlements }, (err, badgeHtml) => {
        if (err) {
            console.error('Header badge render error:', err);
            return done('');
        }
        const partial = `<hx-partial hx-target="#auth-header-slot" hx-swap="innerHTML">${badgeHtml}</hx-partial>`;
        done(partial);
    });
}

function loadCompanyEntitlements(companyId, callback) {
    if (!companyId) return callback(buildEntitlementsFromPlan(null, false));
    const SQL = `
        SELECT p.PlanID, p.PlanName, p.BillingCycle, p.MaxProjects, p.MaxSuppliers, p.FeeAmount
        FROM COMPANY_MVP c
        LEFT JOIN SUBSCRIPTION_PLAN_PHASE2 p ON c.PlanID = p.PlanID
        WHERE c.CompanyID = ? LIMIT 1`;
    app.connection.execute(SQL, [companyId], (err, rows) => {
        if (err || !rows || rows.length === 0) return callback(buildEntitlementsFromPlan(null, true));
        callback(buildEntitlementsFromPlan(rows[0], true));
    });
}

function decorateOrderFlags(orders) {
    return (orders || []).map((o) => ({
        ...o,
        isDraft: o.Status === 'Draft',
        isPending: o.Status === 'Pending',
        isApproved: o.Status === 'Approved',
        isShipped: o.Status === 'Shipped',
        isDelivered: o.Status === 'Delivered'
    }));
}

function renderLandingAfterAuth(req, res, authUser, toastMsg, toastType = 'success') {
    loadCompanyEntitlements(authUser ? authUser.companyId : null, (entitlements) => {
        req.entitlements = entitlements;
        res.locals.entitlements = entitlements;
        buildHeaderAuthPartial(res, authUser, entitlements, (headerPartial) => {
        res.set('HX-Push-Url', '/');
        const statsSQL = `
            SELECT
                (SELECT COUNT(*) FROM MATERIAL_MVP) AS totalMaterials,
                (SELECT COUNT(*) FROM ORDER_MVP) AS totalOrders,
                (SELECT COUNT(*) FROM ORDER_MVP WHERE Status = 'Pending') AS openRfqs,
                (SELECT COUNT(*) FROM QUOTE_MVP) AS totalQuotes,
                (SELECT COUNT(*) FROM COMPANY_MVP WHERE CompanyID <> 999999999) AS totalCompanies,
                COALESCE((SELECT SUM(QuotedTotal) FROM QUOTE_MVP WHERE Status = 'Accepted'), 0) AS contractedValue`;
        const trackingSQL = `
            SELECT o.OrderID, o.OrderDate, o.Status, c.CompanyName AS ContractorName,
                   (SELECT COUNT(*) FROM QUOTE_MVP q WHERE q.OrderID = o.OrderID) AS QuoteCount,
                   (SELECT s.CompanyName FROM QUOTE_MVP q2 JOIN COMPANY_MVP s ON q2.SupplierID = s.CompanyID
                    WHERE q2.OrderID = o.OrderID AND q2.Status = 'Accepted' LIMIT 1) AS WinningSupplier,
                   (SELECT q3.QuotedTotal FROM QUOTE_MVP q3
                    WHERE q3.OrderID = o.OrderID AND q3.Status = 'Accepted' LIMIT 1) AS AcceptedTotal
            FROM ORDER_MVP o
            LEFT JOIN COMPANY_MVP c ON o.ContractorID = c.CompanyID
            ORDER BY o.OrderID DESC LIMIT 12`;

        app.connection.query(statsSQL, (err, stats) => {
            app.connection.query(trackingSQL, (err2, orders) => {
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

                app.connection.query(flashSQL, (err3, flashDeals) => {
                    app.connection.query(newsSQL, (err4, rawNews) => {
                        app.connection.query(bannerSQL, (err5, activeBanners) => {
                            const announcements = (rawNews || []).map((n) => ({
                                ...n,
                                isTender: n.ArticleType === 'Tender',
                                isSystem: n.ArticleType === 'System'
                            }));
                            renderWithToast(res, 'dashboard', {
                                authUser,
                                entitlements,
                                activeStatus: 'All',
                                filterAll: true,
                                stats: stats && stats[0] ? stats[0] : {},
                                orders: decorateOrderFlags(orders),
                                flashDeals: flashDeals || [],
                                announcements,
                                banners: activeBanners || []
                            }, toastMsg, toastType, headerPartial);
                        });
                    });
                });
            });
        });
        });
    });
}

// GET /auth/login - Login form + Quick Demo Accounts
app.get('/login', (req, res) => {
    const sampleSQL = `
        (SELECT u.UserID, u.Email, u.Role, c.CompanyID, c.CompanyName, c.CompanyType
         FROM USER_MVP u JOIN COMPANY_MVP c ON u.CompanyID = c.CompanyID
         WHERE c.CompanyType = 'Contractor' ORDER BY c.CompanyID ASC LIMIT 1)
        UNION ALL
        (SELECT u.UserID, u.Email, u.Role, c.CompanyID, c.CompanyName, c.CompanyType
         FROM USER_MVP u JOIN COMPANY_MVP c ON u.CompanyID = c.CompanyID
         WHERE c.CompanyType = 'Supplier' AND c.CompanyID <> 999999999 ORDER BY c.CompanyID ASC LIMIT 1)`;
    app.connection.query(sampleSQL, (err, samples) => {
        let demoContractor = null;
        let demoSupplier = null;
        (samples || []).forEach((s) => {
            if (s.CompanyType === 'Contractor' && !demoContractor) demoContractor = s;
            if (s.CompanyType === 'Supplier' && !demoSupplier) demoSupplier = s;
        });
        res.render('auth/login', {
            authUser: getAuthUser(req),
            demoContractor,
            demoSupplier
        });
    });
});

// POST /auth/login - Verify Email & Password and issue Signed Cookies
app.post('/login', (req, res) => {
    const email = (req.body.email || '').trim();
    const password = (req.body.password || '').trim();
    if (!email || !password) {
        return sendToastError(res, 'Please enter both Email and Password.');
    }

    const SQL = `
        SELECT u.UserID, u.Email, u.Role, u.Password,
               c.CompanyID, c.CompanyName, c.CompanyType
        FROM USER_MVP u
        JOIN COMPANY_MVP c ON u.CompanyID = c.CompanyID
        WHERE u.Email = ? LIMIT 1`;

    app.connection.execute(SQL, [email], (err, rows) => {
        if (err) return sendToastError(res, err);
        if (!rows || rows.length === 0 || rows[0].Password !== password) {
            clearAuthCookies(res);
            return sendToastError(res, 'Invalid email or password. Try again or use Quick Demo Login.');
        }

        const account = rows[0];
        setAuthCookies(res, account);
        const authUser = {
            loggedIn: true,
            userId: account.UserID,
            companyId: account.CompanyID,
            companyName: account.CompanyName,
            companyType: account.CompanyType,
            email: account.Email,
            role: account.Role || 'Admin',
            isContractor: account.CompanyType === 'Contractor',
            isSupplier: account.CompanyType === 'Supplier'
        };
        renderLandingAfterAuth(req, res, authUser, `Welcome back, ${account.CompanyName} (${account.CompanyType})!`);
    });
});

// POST /auth/demo/:role - 1-Click Quick Demo Login for Live Class Demonstration
app.post('/demo/:role', (req, res) => {
    const targetType = req.params.role === 'Supplier' ? 'Supplier' : 'Contractor';
    const SQL = `
        SELECT u.UserID, u.Email, u.Role, c.CompanyID, c.CompanyName, c.CompanyType
        FROM USER_MVP u
        JOIN COMPANY_MVP c ON u.CompanyID = c.CompanyID
        WHERE c.CompanyType = ? AND c.CompanyID <> 999999999
        ORDER BY c.CompanyID ASC LIMIT 1`;

    app.connection.execute(SQL, [targetType], (err, rows) => {
        if (err) return sendToastError(res, err);
        if (!rows || rows.length === 0) {
            return sendToastError(res, `No ${targetType} demo account found. Please sign up a new ${targetType}.`);
        }
        const account = rows[0];
        setAuthCookies(res, account);
        const authUser = {
            loggedIn: true,
            userId: account.UserID,
            companyId: account.CompanyID,
            companyName: account.CompanyName,
            companyType: account.CompanyType,
            email: account.Email,
            role: account.Role || 'Admin',
            isContractor: account.CompanyType === 'Contractor',
            isSupplier: account.CompanyType === 'Supplier'
        };
        renderLandingAfterAuth(req, res, authUser, `Switched to ${targetType} Demo Account: ${account.CompanyName}`);
    });
});

// GET /auth/signup - Sign up Contractor / Start Selling as Supplier
app.get('/signup', (req, res) => {
    const preselectSupplier = req.query.role === 'Supplier';
    res.render('auth/signup', {
        authUser: getAuthUser(req),
        preselectSupplier
    });
});

// POST /auth/signup - Transactional onboarding (COMPANY_MVP + USER_MVP)
app.post('/signup', (req, res) => {
    const companyName = (req.body.CompanyName || '').trim();
    const taxCode = (req.body.TaxCode || '').trim();
    const companyType = req.body.CompanyType === 'Supplier' ? 'Supplier' : 'Contractor';
    const address = (req.body.Address || '').trim();
    const email = (req.body.Email || '').trim();
    const role = (req.body.Role || (companyType === 'Contractor' ? 'Procurement Officer' : 'Sales Manager')).trim();
    const password = (req.body.Password || '').trim();

    if (!companyName || !taxCode || !email || !password) {
        return sendToastError(res, 'Please fill in all required company and user account fields.');
    }

    app.connection.getConnection((connErr, conn) => {
        if (connErr) return sendToastError(res, connErr, 'Database connection unavailable.');

        conn.beginTransaction((txErr) => {
            if (txErr) {
                conn.release();
                return sendToastError(res, txErr);
            }

            conn.query("SELECT PlanID FROM SUBSCRIPTION_PLAN_PHASE2 WHERE PlanName='Freemium' LIMIT 1", (pErr, planRows) => {
                const planId = (!pErr && planRows && planRows.length > 0) ? planRows[0].PlanID : null;
                const companySQL = `
                    INSERT INTO COMPANY_MVP (PlanID, CompanyName, TaxCode, CompanyType, Address, SubscriptionStartDate, TrialEndDate)
                    VALUES (?, ?, ?, ?, ?, CURDATE(), DATE_ADD(CURDATE(), INTERVAL 30 DAY))`;

                conn.execute(companySQL, [planId, companyName, taxCode, companyType, address], (cErr, cResult) => {
                    if (cErr) {
                        return conn.rollback(() => {
                            conn.release();
                            sendToastError(res, cErr);
                        });
                    }

                    const newCompanyId = cResult.insertId;
                    const userSQL = `INSERT INTO USER_MVP (CompanyID, Email, Role, Password) VALUES (?, ?, ?, ?)`;
                    conn.execute(userSQL, [newCompanyId, email, role, password], (uErr, uResult) => {
                        if (uErr) {
                            return conn.rollback(() => {
                                conn.release();
                                sendToastError(res, uErr);
                            });
                        }

                        conn.commit((commitErr) => {
                            conn.release();
                            if (commitErr) return sendToastError(res, commitErr);

                            const account = {
                                UserID: uResult.insertId,
                                CompanyID: newCompanyId,
                                CompanyName: companyName,
                                CompanyType: companyType,
                                Email: email,
                                Role: role
                            };
                            setAuthCookies(res, account);
                            const authUser = {
                                loggedIn: true,
                                userId: account.UserID,
                                companyId: account.CompanyID,
                                companyName: account.CompanyName,
                                companyType: account.CompanyType,
                                email: account.Email,
                                role: account.Role,
                                isContractor: companyType === 'Contractor',
                                isSupplier: companyType === 'Supplier'
                            };
                            renderLandingAfterAuth(req, res, authUser, `Registered & signed in as ${companyName} (${companyType})!`);
                        });
                    });
                });
            });
        });
    });
});

// POST /auth/logout - Clear Signed Cookies
app.post('/logout', (req, res) => {
    clearAuthCookies(res);
    renderLandingAfterAuth(req, res, null, 'You have signed out safely.', 'info');
});

// PUT / POST /auth/password - Update Logged-In User Account Password (BC7 / BS4)
function handlePasswordChange(req, res) {
    const authUser = getAuthUser(req);
    if (!authUser || !authUser.userId) {
        return sendToastError(res, 'Please sign in first to update your account password.');
    }
    const currentPwd = (req.body.currentPassword || '').trim();
    const newPwd = (req.body.newPassword || '').trim();
    if (!currentPwd || !newPwd || newPwd.length < 4) {
        return sendToastError(res, 'Please enter your current password and a new password (at least 4 characters).');
    }

    app.connection.execute(
        "SELECT Password FROM USER_MVP WHERE UserID = ? LIMIT 1",
        [authUser.userId],
        (err, rows) => {
            if (err || !rows || rows.length === 0) return sendToastError(res, err || 'User account not found.');
            if (rows[0].Password !== currentPwd) {
                return sendToastError(res, 'Current password is incorrect.');
            }
            app.connection.execute(
                "UPDATE USER_MVP SET Password = ? WHERE UserID = ?",
                [newPwd, authUser.userId],
                (uErr) => {
                    if (uErr) return sendToastError(res, uErr);
                    res.set('HX-Retarget', '#toast');
                    res.set('HX-Reswap', 'innerHTML');
                    res.send(buildToastBox(`Password updated successfully for ${authUser.email}!`, 'success'));
                }
            );
        }
    );
}

app.put('/password', handlePasswordChange);
app.post('/password', handlePasswordChange);

module.exports = app;

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function buildToastBox(message, type = 'success') {
    const iconMap = {
        success: 'bi-check-circle-fill',
        danger: 'bi-exclamation-triangle-fill',
        warning: 'bi-exclamation-circle-fill',
        info: 'bi-info-circle-fill'
    };
    const icon = iconMap[type] || iconMap.info;
    return `<div class="alert alert-${type} shadow border-0 d-flex align-items-center justify-content-between gap-3 mb-2 toast-alert" role="alert" hx-on::after:process="setTimeout(() => this.remove(), 4000)">
        <div><i class="bi ${icon} me-2"></i>${escapeHtml(message)}</div>
        <button type="button" class="btn-close" aria-label="Close" onclick="this.closest('.toast-alert').remove()"></button>
    </div>`;
}

function toastPartial(message, type = 'success') {
    return `<hx-partial hx-target="#toast" hx-swap="innerHTML">${buildToastBox(message, type)}</hx-partial>`;
}

function sendToastError(res, err, fallbackMsg = 'Database operation failed.') {
    if (err) {
        console.error('SQL/App Error:', err.code || err.message || err);
    }
    let msg = fallbackMsg;
    if (typeof err === 'string') {
        msg = err;
    } else if (err && (err.errno === 1451 || err.code === 'ER_ROW_IS_REFERENCED_2')) {
        msg = 'Cannot delete this record because it is referenced by existing orders, materials, or quotes.';
    } else if (err && (err.errno === 1062 || err.code === 'ER_DUP_ENTRY')) {
        msg = 'Duplicate entry: a record with this unique Tax Code, Email, or ID already exists.';
    } else if (err && err.sqlMessage) {
        msg = err.sqlMessage;
    }
    res.set('HX-Retarget', '#toast');
    res.set('HX-Reswap', 'innerHTML');
    return res.status(400).send(buildToastBox(msg, 'danger'));
}

function doSQL(pool, SQL, params, res, callback) {
    pool.execute(SQL, params, function (err, data) {
        if (err) {
            sendToastError(res, err);
        } else {
            callback(data);
        }
    });
}

function getAuthUser(req) {
    if (!req.signedCookies || req.signedCookies.loggedIn !== 'true') {
        return null;
    }
    const companyType = req.signedCookies.companyType || '';
    return {
        loggedIn: true,
        userId: parseInt(req.signedCookies.userId, 10) || null,
        companyId: parseInt(req.signedCookies.companyId, 10) || null,
        companyName: req.signedCookies.companyName || '',
        companyType: companyType,
        email: req.signedCookies.email || '',
        role: req.signedCookies.role || 'Admin',
        isContractor: companyType === 'Contractor',
        isSupplier: companyType === 'Supplier'
    };
}

function renderWithToast(res, view, data, toastMsg, toastType = 'success', extraPartials = '') {
    res.render(view, data, (err, html) => {
        if (err) {
            console.error('Render error:', err);
            return sendToastError(res, 'Failed to render view.');
        }
        const suffix = (toastMsg ? toastPartial(toastMsg, toastType) : '') + (extraPartials || '');
        res.send(html + suffix);
    });
}

function ensureSchema(pool, done) {
    const steps = [
        // 0. Create Phase 2 QUOTE_ITEM_PHASE2 table (from ERModel.md) if missing in the A3 database
        (next) => {
            const createSQL = `
                CREATE TABLE IF NOT EXISTS QUOTE_ITEM_PHASE2 (
                    QuoteID INT NOT NULL,
                    MaterialID INT NOT NULL,
                    QuotedUnitPrice FLOAT NOT NULL,
                    PRIMARY KEY (QuoteID, MaterialID),
                    CONSTRAINT fk_quoteitem_quote FOREIGN KEY (QuoteID) REFERENCES QUOTE_MVP(QuoteID) ON DELETE CASCADE,
                    CONSTRAINT fk_quoteitem_material FOREIGN KEY (MaterialID) REFERENCES MATERIAL_MVP(MaterialID)
                )`;
            pool.query(createSQL, (err) => {
                if (err) console.error('ensureSchema QUOTE_ITEM_PHASE2:', err.sqlMessage || err);
                next();
            });
        },
        // 1. Check and expand ORDER_MVP chk_orderStatus constraint
        (next) => {
            const q = `SELECT CHECK_CLAUSE FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS
                       WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'chk_orderStatus'`;
            pool.query(q, (err, rows) => {
                if (err || !rows || rows.length === 0) return next();
                const clause = String(rows[0].CHECK_CLAUSE || '');
                if (clause.includes('Draft') && clause.includes('Shipped')) return next();
                pool.query("ALTER TABLE ORDER_MVP DROP CHECK chk_orderStatus", () => {
                    pool.query(
                        "ALTER TABLE ORDER_MVP ADD CONSTRAINT chk_orderStatus CHECK (Status IN ('Draft', 'Pending', 'Approved', 'Shipped', 'Delivered'))",
                        () => next()
                    );
                });
            });
        },
        // 2. Ensure USER_MVP.Password column exists
        (next) => {
            const q = `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS
                       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'USER_MVP' AND COLUMN_NAME = 'Password'`;
            pool.query(q, (err, rows) => {
                if (!err && rows && rows[0].cnt === 0) {
                    pool.query("ALTER TABLE USER_MVP ADD COLUMN Password VARCHAR(100) NOT NULL DEFAULT '123456'", () => next());
                } else {
                    next();
                }
            });
        },
        // 3. Ensure MATERIAL_MVP.Photo column exists
        (next) => {
            const q = `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS
                       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MATERIAL_MVP' AND COLUMN_NAME = 'Photo'`;
            pool.query(q, (err, rows) => {
                if (!err && rows && rows[0].cnt === 0) {
                    pool.query("ALTER TABLE MATERIAL_MVP ADD COLUMN Photo VARCHAR(255) DEFAULT NULL", () => next());
                } else {
                    next();
                }
            });
        },
        // 4. Ensure ON DELETE CASCADE on ORDER_ITEM_MVP & QUOTE_ITEM_PHASE2
        (next) => {
            const q = `SELECT DELETE_RULE FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS
                       WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'fk_orderitem_order'`;
            pool.query(q, (err, rows) => {
                if (!err && rows && rows.length > 0 && rows[0].DELETE_RULE !== 'CASCADE') {
                    pool.query("ALTER TABLE ORDER_ITEM_MVP DROP FOREIGN KEY fk_orderitem_order", () => {
                        pool.query(
                            "ALTER TABLE ORDER_ITEM_MVP ADD CONSTRAINT fk_orderitem_order FOREIGN KEY (OrderID) REFERENCES ORDER_MVP(OrderID) ON DELETE CASCADE ON UPDATE RESTRICT",
                            () => next()
                        );
                    });
                } else {
                    next();
                }
            });
        },
        (next) => {
            const q = `SELECT DELETE_RULE FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS
                       WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'fk_quoteitem_quote'`;
            pool.query(q, (err, rows) => {
                if (!err && rows && rows.length > 0 && rows[0].DELETE_RULE !== 'CASCADE') {
                    pool.query("ALTER TABLE QUOTE_ITEM_PHASE2 DROP FOREIGN KEY fk_quoteitem_quote", () => {
                        pool.query(
                            "ALTER TABLE QUOTE_ITEM_PHASE2 ADD CONSTRAINT fk_quoteitem_quote FOREIGN KEY (QuoteID) REFERENCES QUOTE_MVP(QuoteID) ON DELETE CASCADE ON UPDATE RESTRICT",
                            () => next()
                        );
                    });
                } else {
                    next();
                }
            });
        },
        // 5. Seed standard construction categories if missing
        (next) => {
            const seedSQL = `
                INSERT INTO CATEGORY_PHASE2 (CategoryName)
                SELECT * FROM (
                    SELECT 'Steel & Metals' AS CategoryName UNION ALL
                    SELECT 'Cement & Concrete' UNION ALL
                    SELECT 'Sand, Stone & Bricks' UNION ALL
                    SELECT 'Wood & Formwork' UNION ALL
                    SELECT 'MEP & Accessories' UNION ALL
                    SELECT 'Paint & Waterproofing'
                ) AS seed_cats
                WHERE NOT EXISTS (
                    SELECT 1 FROM CATEGORY_PHASE2 c WHERE c.CategoryName = seed_cats.CategoryName
                )`;
            pool.query(seedSQL, () => next());
        },
        // 6. Seed SaaS subscription plans if missing
        (next) => {
            const seedPlans = `
                INSERT INTO SUBSCRIPTION_PLAN_PHASE2 (PlanName, BillingCycle, MaxProjects, MaxSuppliers, FeeAmount)
                SELECT * FROM (
                    SELECT 'Freemium' AS PlanName, 'Free' AS BillingCycle, 2 AS MaxProjects, 5 AS MaxSuppliers, 0.0 AS FeeAmount UNION ALL
                    SELECT 'Pro Tier', 'Monthly', 15, 50, 49.0 UNION ALL
                    SELECT 'Enterprise', 'Yearly', NULL, NULL, 499.0
                ) AS seed_plans
                WHERE NOT EXISTS (
                    SELECT 1 FROM SUBSCRIPTION_PLAN_PHASE2 p WHERE p.PlanName = seed_plans.PlanName
                )`;
            pool.query(seedPlans, () => next());
        },
        // 7. Ensure every company has at least one USER_MVP account
        (next) => {
            const userSeed = `
                INSERT INTO USER_MVP (CompanyID, Email, Role, Password)
                SELECT c.CompanyID, CONCAT('company', c.CompanyID, '@buildsync.local'), 'Admin', '123456'
                FROM COMPANY_MVP c
                LEFT JOIN USER_MVP u ON c.CompanyID = u.CompanyID
                WHERE u.UserID IS NULL`;
            pool.query(userSeed, () => next());
        },
        // 8. Bootstrap Future Scope tables from ERModel.md & Assignment 3 DDL (ANNOUNCEMENT_FUTURE, BACKUP_PLAN_FUTURE, BANNER_AD_FUTURE)
        (next) => {
            const sql = `
                CREATE TABLE IF NOT EXISTS ANNOUNCEMENT_FUTURE (
                    ArticleID INT PRIMARY KEY AUTO_INCREMENT,
                    Title VARCHAR(255) NOT NULL,
                    Content TEXT,
                    PublishDate DATE,
                    ArticleType VARCHAR(50) DEFAULT 'News'
                )`;
            pool.query(sql, () => next());
        },
        (next) => {
            const sql = `
                CREATE TABLE IF NOT EXISTS BACKUP_PLAN_FUTURE (
                    PlanID INT PRIMARY KEY AUTO_INCREMENT,
                    PrimaryOrderID INT NOT NULL,
                    BackupSupplierID INT NOT NULL,
                    Fee FLOAT DEFAULT 0.0,
                    TriggerCondition VARCHAR(255),
                    Status VARCHAR(30) NOT NULL DEFAULT 'Pending',
                    CONSTRAINT fk_backup_order FOREIGN KEY (PrimaryOrderID) REFERENCES ORDER_MVP(OrderID) ON DELETE CASCADE,
                    CONSTRAINT fk_backup_supplier FOREIGN KEY (BackupSupplierID) REFERENCES COMPANY_MVP(CompanyID)
                )`;
            pool.query(sql, () => {
                const colQ = `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS
                              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'BACKUP_PLAN_FUTURE' AND COLUMN_NAME = 'Status'`;
                pool.query(colQ, (err, rows) => {
                    if (!err && rows && rows[0].cnt === 0) {
                        pool.query("ALTER TABLE BACKUP_PLAN_FUTURE ADD COLUMN Status VARCHAR(30) NOT NULL DEFAULT 'Pending'", () => next());
                    } else {
                        next();
                    }
                });
            });
        },
        (next) => {
            const sql = `
                CREATE TABLE IF NOT EXISTS BANNER_AD_FUTURE (
                    AdID INT PRIMARY KEY AUTO_INCREMENT,
                    SupplierID INT NOT NULL,
                    AdTitle VARCHAR(150) NOT NULL,
                    ImageURL VARCHAR(255),
                    StartDate DATE,
                    EndDate DATE,
                    CONSTRAINT fk_banner_supplier FOREIGN KEY (SupplierID) REFERENCES COMPANY_MVP(CompanyID)
                )`;
            pool.query(sql, () => next());
        },
        // 9. Seed initial announcements and sponsored supplier banner campaigns if empty
        (next) => {
            const seedNews = `
                INSERT INTO ANNOUNCEMENT_FUTURE (Title, Content, PublishDate, ArticleType)
                SELECT * FROM (
                    SELECT 'Build-Sync v2.5 Live: Itemized RFQ Bidding & Supply Chain Contingency' AS Title,
                           'Contractors can now compare unit-price breakdowns across multiple suppliers and attach backup supplier contingency plans to critical orders.' AS Content,
                           CURDATE() AS PublishDate,
                           'System' AS ArticleType
                    UNION ALL
                    SELECT 'Public Infrastructure Tender: Taipei MRT Structural Rebar & Ready-Mix Package',
                           'Qualified steel and concrete suppliers are invited to submit pre-qualification bids and bulk unit pricing before month-end.',
                           CURDATE(),
                           'Tender'
                    UNION ALL
                    SELECT 'Construction Material Market Brief: Cement, Structural Steel & MEP Conduit Trends',
                           'Regional Portland cement prices remain stable while high-grade seismic rebar and copper MEP conduits see strong Q4 site demand.',
                           DATE_SUB(CURDATE(), INTERVAL 2 DAY),
                           'News'
                ) AS s
                WHERE NOT EXISTS (SELECT 1 FROM ANNOUNCEMENT_FUTURE LIMIT 1)`;
            pool.query(seedNews, () => next());
        },
        (next) => {
            pool.query("SELECT COUNT(*) AS cnt FROM BANNER_AD_FUTURE", (err, rows) => {
                if (err || !rows || rows[0].cnt > 0) return next();
                pool.query(
                    "SELECT CompanyID, CompanyName FROM COMPANY_MVP WHERE CompanyType = 'Supplier' AND CompanyID <> 999999999 ORDER BY CompanyID ASC LIMIT 2",
                    (sErr, sups) => {
                        if (sErr || !sups || sups.length === 0) return next();
                        const s1 = sups[0].CompanyID;
                        const s2 = sups[1] ? sups[1].CompanyID : s1;
                        const ins = `
                            INSERT INTO BANNER_AD_FUTURE (SupplierID, AdTitle, ImageURL, StartDate, EndDate)
                            VALUES
                            (?, 'Bulk Structural Steel & Seismic Rebar — 48h Guaranteed Site Dispatch', '/images/supplier-partners.svg', CURDATE(), DATE_ADD(CURDATE(), INTERVAL 60 DAY)),
                            (?, 'ISO-Certified Ready-Mix Concrete & Waterproofing Package — 8% Fleet Discount', '/images/construction-hero.svg', CURDATE(), DATE_ADD(CURDATE(), INTERVAL 45 DAY))`;
                        pool.execute(ins, [s1, s2], () => next());
                    }
                );
            });
        }
    ];

    let idx = 0;
    function runNext() {
        if (idx >= steps.length) {
            return done && done();
        }
        const fn = steps[idx++];
        fn(runNext);
    }
    runNext();
}

module.exports = {
    escapeHtml,
    buildToastBox,
    toastPartial,
    sendToastError,
    doSQL,
    getAuthUser,
    renderWithToast,
    ensureSchema
};

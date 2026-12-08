-- ============================================================================
-- Build-Sync Construction Material Procurement Platform
-- Assignment #5 Database Migration & Seed Script (MySQL 8.0+)
-- Preserves 100% of Assignment #3 tables and ETL data.
-- NOTE: app.js runs the same steps idempotently at startup (routes/dbHelper.js ensureSchema).
-- ============================================================================

USE BuildSync;

-- 1. Create Phase 2 QUOTE_ITEM_PHASE2 (ERModel.md) for itemized supplier quotations
CREATE TABLE IF NOT EXISTS QUOTE_ITEM_PHASE2 (
    QuoteID INT NOT NULL,
    MaterialID INT NOT NULL,
    QuotedUnitPrice FLOAT NOT NULL,
    PRIMARY KEY (QuoteID, MaterialID),
    CONSTRAINT fk_quoteitem_quote FOREIGN KEY (QuoteID) REFERENCES QUOTE_MVP(QuoteID) ON DELETE CASCADE,
    CONSTRAINT fk_quoteitem_material FOREIGN KEY (MaterialID) REFERENCES MATERIAL_MVP(MaterialID)
);

-- 2. Expand ORDER_MVP status lifecycle:
--    Draft -> Pending (sent to suppliers) -> Approved -> Shipped -> Delivered
ALTER TABLE ORDER_MVP DROP CHECK chk_orderStatus;
ALTER TABLE ORDER_MVP ADD CONSTRAINT chk_orderStatus
    CHECK (Status IN ('Draft', 'Pending', 'Approved', 'Shipped', 'Delivered'));

-- 3. Authentication password column (existing ETL users get demo password '123456')
ALTER TABLE USER_MVP ADD COLUMN Password VARCHAR(100) NOT NULL DEFAULT '123456';

-- 4. Material photo column (HTMX Lab Section 7.8)
ALTER TABLE MATERIAL_MVP ADD COLUMN Photo VARCHAR(255) DEFAULT NULL;

-- 5. Seed construction categories from Sitemap (E1..E8)
INSERT INTO CATEGORY_PHASE2 (CategoryName)
SELECT * FROM (
    SELECT 'Steel & Metals' AS CategoryName UNION ALL
    SELECT 'Cement & Concrete' UNION ALL
    SELECT 'Sand, Stone & Bricks' UNION ALL
    SELECT 'Wood & Formwork' UNION ALL
    SELECT 'MEP & Accessories' UNION ALL
    SELECT 'Paint & Waterproofing'
) AS seed_cats
WHERE NOT EXISTS (SELECT 1 FROM CATEGORY_PHASE2 c WHERE c.CategoryName = seed_cats.CategoryName);

-- 6. Seed SaaS subscription tiers from Sitemap (P1..P3)
INSERT INTO SUBSCRIPTION_PLAN_PHASE2 (PlanName, BillingCycle, MaxProjects, MaxSuppliers, FeeAmount)
SELECT * FROM (
    SELECT 'Freemium' AS PlanName, 'Free' AS BillingCycle, 2 AS MaxProjects, 5 AS MaxSuppliers, 0.0 AS FeeAmount UNION ALL
    SELECT 'Pro Tier', 'Monthly', 15, 50, 49.0 UNION ALL
    SELECT 'Enterprise', 'Yearly', NULL, NULL, 499.0
) AS seed_plans
WHERE NOT EXISTS (SELECT 1 FROM SUBSCRIPTION_PLAN_PHASE2 p WHERE p.PlanName = seed_plans.PlanName);

-- 7. Ensure every company has at least one login account
INSERT INTO USER_MVP (CompanyID, Email, Role, Password)
SELECT c.CompanyID, CONCAT('company', c.CompanyID, '@buildsync.local'), 'Admin', '123456'
FROM COMPANY_MVP c
LEFT JOIN USER_MVP u ON c.CompanyID = u.CompanyID
WHERE u.UserID IS NULL;

-- ============================================================================
-- 8. Future Scope Entities from Assignment 3 DDL & ERModel.md (C1-C3, BC6, BS5)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ANNOUNCEMENT_FUTURE (
    ArticleID INT PRIMARY KEY AUTO_INCREMENT,
    Title VARCHAR(255) NOT NULL,
    Content TEXT,
    PublishDate DATE,
    ArticleType VARCHAR(50) DEFAULT 'News'
);

CREATE TABLE IF NOT EXISTS BACKUP_PLAN_FUTURE (
    PlanID INT PRIMARY KEY AUTO_INCREMENT,
    PrimaryOrderID INT NOT NULL,
    BackupSupplierID INT NOT NULL,
    Fee FLOAT DEFAULT 0.0,
    TriggerCondition VARCHAR(255),
    Status VARCHAR(30) NOT NULL DEFAULT 'Pending',
    CONSTRAINT fk_backup_order FOREIGN KEY (PrimaryOrderID) REFERENCES ORDER_MVP(OrderID) ON DELETE CASCADE,
    CONSTRAINT fk_backup_supplier FOREIGN KEY (BackupSupplierID) REFERENCES COMPANY_MVP(CompanyID)
);

CREATE TABLE IF NOT EXISTS BANNER_AD_FUTURE (
    AdID INT PRIMARY KEY AUTO_INCREMENT,
    SupplierID INT NOT NULL,
    AdTitle VARCHAR(150) NOT NULL,
    ImageURL VARCHAR(255),
    StartDate DATE,
    EndDate DATE,
    CONSTRAINT fk_banner_supplier FOREIGN KEY (SupplierID) REFERENCES COMPANY_MVP(CompanyID)
);

-- 9. Seed initial Construction Announcements, Tenders & System Updates if empty
INSERT INTO ANNOUNCEMENT_FUTURE (Title, Content, PublishDate, ArticleType)
SELECT * FROM (
    SELECT 'Build-Sync v2.5 Live: Itemized RFQ Bidding & Supply Chain Contingency' AS Title,
           'Contractors can now compare unit-price breakdowns across multiple suppliers and attach backup supplier contingency plans to critical orders.' AS Content,
           CURDATE() AS PublishDate,
           'System' AS ArticleType
    UNION ALL
    SELECT 'Public Infrastructure Tender: Taipei MRT Wanda Line Structural Rebar & Ready-Mix Package',
           'Qualified steel and concrete suppliers are invited to submit pre-qualification bids and bulk unit pricing before month-end.',
           CURDATE(),
           'Tender'
    UNION ALL
    SELECT 'Q4 Construction Material Price Index: Portland Cement & MEP Conduit Trends',
           'Regional cement prices remain stable while copper MEP cabling sees high demand across commercial high-rise sites.',
           DATE_SUB(CURDATE(), INTERVAL 2 DAY),
           'News'
) AS seed_news
WHERE NOT EXISTS (SELECT 1 FROM ANNOUNCEMENT_FUTURE LIMIT 1);

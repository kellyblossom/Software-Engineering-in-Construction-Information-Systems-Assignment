-- ============================================================================
-- Build-Sync Construction Material Procurement Platform
-- Assignment #5 Database Migration & Seed Script (MySQL 8.0+ / 9.x)
-- Preserves 100% of Assignment #3 3NF Tables and ETL Data
-- ============================================================================

USE BuildSync;

-- 1. Expand ORDER_MVP status lifecycle to support Story (b) & Delivery Tracking:
--    Draft (editable/deletable before sending) -> Pending (sent to suppliers)
--    -> Approved (quote accepted) -> Shipped -> Delivered
ALTER TABLE ORDER_MVP DROP CHECK chk_orderStatus;
ALTER TABLE ORDER_MVP ADD CONSTRAINT chk_orderStatus
    CHECK (Status IN ('Draft', 'Pending', 'Approved', 'Shipped', 'Delivered'));

-- 2. Enable ON DELETE CASCADE on child line-item tables (HTMX Lab Section 7.7)
--    so Draft RFQs with items and withdrawn Quotes with line items delete cleanly
ALTER TABLE ORDER_ITEM_MVP DROP FOREIGN KEY fk_orderitem_order;
ALTER TABLE ORDER_ITEM_MVP ADD CONSTRAINT fk_orderitem_order
    FOREIGN KEY (OrderID) REFERENCES ORDER_MVP(OrderID)
    ON DELETE CASCADE ON UPDATE RESTRICT;

ALTER TABLE QUOTE_ITEM_PHASE2 DROP FOREIGN KEY fk_quoteitem_quote;
ALTER TABLE QUOTE_ITEM_PHASE2 ADD CONSTRAINT fk_quoteitem_quote
    FOREIGN KEY (QuoteID) REFERENCES QUOTE_MVP(QuoteID)
    ON DELETE CASCADE ON UPDATE RESTRICT;

-- 3. Add authentication password column to USER_MVP (Express Lab 3-5)
--    Existing ETL users receive default password '123456' for testing/demo
ALTER TABLE USER_MVP
    ADD COLUMN Password VARCHAR(100) NOT NULL DEFAULT '123456';

-- 4. Add Photo column to MATERIAL_MVP for material image uploads (HTMX Lab Section 7.8)
ALTER TABLE MATERIAL_MVP
    ADD COLUMN Photo VARCHAR(255) DEFAULT NULL;

-- 5. Seed Phase 2 Construction Material Categories from Sitemap (E1..E8)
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
);

-- 6. Seed Phase 2 SaaS Subscription Tiers from Sitemap (P1..P3) & ERModel.md
INSERT INTO SUBSCRIPTION_PLAN_PHASE2 (PlanName, BillingCycle, MaxProjects, MaxSuppliers, FeeAmount)
SELECT * FROM (
    SELECT 'Freemium' AS PlanName, 'Free' AS BillingCycle, 2 AS MaxProjects, 5 AS MaxSuppliers, 0.0 AS FeeAmount UNION ALL
    SELECT 'Pro Tier', 'Monthly', 15, 50, 49.0 UNION ALL
    SELECT 'Enterprise', 'Yearly', NULL, NULL, 499.0
) AS seed_plans
WHERE NOT EXISTS (
    SELECT 1 FROM SUBSCRIPTION_PLAN_PHASE2 p WHERE p.PlanName = seed_plans.PlanName
);

-- 7. Ensure every company in COMPANY_MVP has at least one user account in USER_MVP
INSERT INTO USER_MVP (CompanyID, Email, Role, Password)
SELECT c.CompanyID,
       CONCAT('company', c.CompanyID, '@buildsync.local'),
       'Admin',
       '123456'
FROM COMPANY_MVP c
LEFT JOIN USER_MVP u ON c.CompanyID = u.CompanyID
WHERE u.UserID IS NULL;

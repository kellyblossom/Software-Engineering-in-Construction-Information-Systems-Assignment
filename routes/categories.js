const express = require('express');
const app = express.Router();
const {
    toastPartial,
    sendToastError,
    doSQL,
    renderWithToast
} = require('./dbHelper');

// 6.1 READ all construction material categories (HTMX Lab Section 6.1)
app.get(['/', ''], function (req, res) {
    const keyword = (req.query.keyword || '').trim();
    const whereSQL = keyword ? 'WHERE c.CategoryName LIKE ?' : '';
    const params = keyword ? [`%${keyword}%`] : [];
    const SQL = `
        SELECT c.CategoryID, c.CategoryName,
               (SELECT COUNT(*) FROM MATERIAL_MVP m WHERE m.CategoryID = c.CategoryID) AS MaterialCount,
               ROUND(COALESCE((SELECT AVG(m2.BasePrice) FROM MATERIAL_MVP m2 WHERE m2.CategoryID = c.CategoryID), 0), 2) AS AvgPrice
        FROM CATEGORY_PHASE2 c
        ${whereSQL}
        ORDER BY c.CategoryID ASC`;
    doSQL(app.connection, SQL, params, res, function (data) {
        const list = data || [];
        const totalLinkedMaterials = list.reduce((sum, r) => sum + Number(r.MaterialCount || 0), 0);
        res.render('categories/index', {
            categories: list,
            keyword,
            totalCategories: list.length,
            totalLinkedMaterials
        });
    });
});

// 6.2 CREATE a new category row via hx-post + hx-swap="beforebegin" (HTMX Lab Section 6.2 & 9.3)
app.post('/', function (req, res) {
    const name = (req.body.CategoryName || '').trim();
    if (!name) {
        return sendToastError(res, 'Category name cannot be empty.');
    }
    const SQL = "INSERT INTO CATEGORY_PHASE2 (CategoryName) VALUES (?)";
    doSQL(app.connection, SQL, [name], res, function (data) {
        renderWithToast(res, 'categories/row', {
            CategoryID: data.insertId,
            CategoryName: name,
            MaterialCount: 0
        }, `Category "${name}" (#${data.insertId}) added!`);
    });
});

// 6.4a GET inline edit form for a category (HTMX Lab Section 6.4)
app.get('/:id', function (req, res) {
    const SQL = "SELECT CategoryID, CategoryName FROM CATEGORY_PHASE2 WHERE CategoryID = ?";
    doSQL(app.connection, SQL, [req.params.id], res, function (data) {
        if (!data || data.length === 0) return sendToastError(res, 'Category not found.');
        res.render('categories/edit', data[0]);
    });
});

// 6.4b PUT update or cancel inline category edit (HTMX Lab Section 6.4)
app.put('/:id', function (req, res) {
    const id = req.params.id;
    const showRow = function (toastMsg = null) {
        const SQL = `
            SELECT c.CategoryID, c.CategoryName,
                   (SELECT COUNT(*) FROM MATERIAL_MVP m WHERE m.CategoryID = c.CategoryID) AS MaterialCount
            FROM CATEGORY_PHASE2 c
            WHERE c.CategoryID = ?`;
        doSQL(app.connection, SQL, [id], res, function (data) {
            if (!data || data.length === 0) return sendToastError(res, 'Category not found.');
            renderWithToast(res, 'categories/row', data[0], toastMsg);
        });
    };

    if (req.body.action === 'update') {
        const name = (req.body.CategoryName || '').trim();
        if (!name) return sendToastError(res, 'Category name cannot be empty.');
        const SQL = "UPDATE CATEGORY_PHASE2 SET CategoryName = ? WHERE CategoryID = ?";
        doSQL(app.connection, SQL, [name, id], res, function () {
            showRow(`Updated Category #${id} to "${name}".`);
        });
    } else {
        showRow(null);
    }
});

// 6.3 DELETE a category row via hx-delete (HTMX Lab Section 6.3)
app.delete('/:id', function (req, res) {
    const id = req.params.id;
    const SQL = "DELETE FROM CATEGORY_PHASE2 WHERE CategoryID = ?";
    doSQL(app.connection, SQL, [id], res, function () {
        res.send(toastPartial(`Deleted Category #${id}.`, 'warning'));
    });
});

module.exports = app;

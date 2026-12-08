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

function decorateArticle(a) {
    const type = a.ArticleType || 'News';
    return {
        ...a,
        ArticleType: type,
        isSystem: type === 'System',
        isTender: type === 'Tender',
        isNews: type === 'News'
    };
}

function renderAnnouncements(req, res, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    const validTypes = ['System', 'News', 'Tender'];
    const typeFilter = validTypes.includes(req.query.type) ? req.query.type : '';
    const keyword = (req.query.keyword || '').trim();

    const conditions = [];
    const params = [];
    if (typeFilter) {
        conditions.push('ArticleType = ?');
        params.push(typeFilter);
    }
    if (keyword) {
        conditions.push('(Title LIKE ? OR Content LIKE ?)');
        params.push(`%${keyword}%`, `%${keyword}%`);
    }
    const whereSQL = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

    const SQL = `
        SELECT ArticleID, Title, Content, PublishDate, ArticleType
        FROM ANNOUNCEMENT_FUTURE
        ${whereSQL}
        ORDER BY PublishDate DESC, ArticleID DESC
        LIMIT 50`;

    app.connection.execute(SQL, params, (err, rows) => {
        if (err) return sendToastError(res, err);
        const activeType = typeFilter || 'All';
        renderWithToast(res, 'announcements/index', {
            authUser,
            keyword,
            today: new Date().toISOString().slice(0, 10),
            activeType,
            filterAll: activeType === 'All',
            filterSystem: activeType === 'System',
            filterNews: activeType === 'News',
            filterTender: activeType === 'Tender',
            articles: (rows || []).map(decorateArticle)
        }, toastMsg, toastType);
    });
}

// 1. READ Industry News, Public Construction Tenders & System Updates (Sitemap C2 & C3)
app.get(['/', ''], (req, res) => {
    renderAnnouncements(req, res);
});

// 2. CREATE New Construction Tender / News Bulletin (POST /announcements/add) — Enterprise Only
app.post('/add', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageAnnouncements) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Publish Construction Tenders & Announcements');
    }
    const title = (req.body.Title || '').trim();
    const content = (req.body.Content || '').trim();
    const validTypes = ['System', 'News', 'Tender'];
    const articleType = validTypes.includes(req.body.ArticleType) ? req.body.ArticleType : 'News';
    const publishDate = req.body.PublishDate || new Date().toISOString().slice(0, 10);

    if (!title || !content) {
        return sendToastError(res, 'Bulletin Title and Content are required.');
    }

    const SQL = "INSERT INTO ANNOUNCEMENT_FUTURE (Title, Content, PublishDate, ArticleType) VALUES (?, ?, ?, ?)";
    doSQL(app.connection, SQL, [title, content, publishDate, articleType], res, (result) => {
        doSQL(
            app.connection,
            "SELECT ArticleID, Title, Content, PublishDate, ArticleType FROM ANNOUNCEMENT_FUTURE WHERE ArticleID = ?",
            [result.insertId],
            res,
            (rows) => {
                renderWithToast(
                    res,
                    'announcements/row',
                    decorateArticle(rows[0]),
                    `Published ${articleType} bulletin "${title}" (#${result.insertId})!`
                );
            }
        );
    });
});

// 3a. GET Inline Edit Form for Announcement Row (HTMX Lab Section 6.4) — Enterprise Only
app.get('/edit/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageAnnouncements) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Edit Construction Tenders & Announcements');
    }
    doSQL(
        app.connection,
        "SELECT ArticleID, Title, Content, PublishDate, ArticleType FROM ANNOUNCEMENT_FUTURE WHERE ArticleID = ?",
        [req.params.id],
        res,
        (rows) => {
            if (!rows || rows.length === 0) return sendToastError(res, 'Announcement not found.');
            res.render('announcements/edit', decorateArticle(rows[0]));
        }
    );
});

// 3b. PUT Update Announcement Inline — Enterprise Only
app.put('/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageAnnouncements) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Update Construction Tenders & Announcements');
    }
    const id = req.params.id;
    const loadAndRenderRow = (toastMsg = null) => {
        doSQL(
            app.connection,
            "SELECT ArticleID, Title, Content, PublishDate, ArticleType FROM ANNOUNCEMENT_FUTURE WHERE ArticleID = ?",
            [id],
            res,
            (rows) => {
                if (!rows || rows.length === 0) return sendToastError(res, 'Announcement not found.');
                renderWithToast(res, 'announcements/row', decorateArticle(rows[0]), toastMsg);
            }
        );
    };

    if (req.body.action === 'cancel') {
        return loadAndRenderRow(null);
    }

    const title = (req.body.Title || '').trim();
    const content = (req.body.Content || '').trim();
    const validTypes = ['System', 'News', 'Tender'];
    const articleType = validTypes.includes(req.body.ArticleType) ? req.body.ArticleType : 'News';
    const publishDate = req.body.PublishDate || new Date().toISOString().slice(0, 10);

    if (!title || !content) {
        return sendToastError(res, 'Bulletin Title and Content cannot be empty.');
    }

    doSQL(
        app.connection,
        "UPDATE ANNOUNCEMENT_FUTURE SET Title = ?, Content = ?, PublishDate = ?, ArticleType = ? WHERE ArticleID = ?",
        [title, content, publishDate, articleType, id],
        res,
        () => loadAndRenderRow(`Updated bulletin #${id} ("${title}")!`)
    );
});

// 4. DELETE Announcement via hx-delete — Enterprise Only
app.delete('/:id', (req, res) => {
    if (!req.entitlements || !req.entitlements.canManageAnnouncements) {
        return sendUpgradeRequired(req, res, 'Enterprise', 'Delete Construction Tenders & Announcements');
    }
    const id = req.params.id;
    doSQL(app.connection, "DELETE FROM ANNOUNCEMENT_FUTURE WHERE ArticleID = ?", [id], res, () => {
        res.send(toastPartial(`Deleted bulletin #${id}.`, 'warning'));
    });
});

module.exports = app;

const express = require('express');
const app = express.Router();
const {
    sendToastError,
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

module.exports = app;

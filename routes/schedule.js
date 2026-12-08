const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express.Router();
const {
    sendToastError,
    getAuthUser,
    renderWithToast
} = require('./dbHelper');

try {
    const upload = require('express-fileupload');
    app.use(upload());
} catch (e) {
    console.warn("Notice: 'express-fileupload' unavailable in schedule router.");
}

function subtractDays(dateStr, days) {
    const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00Z');
    if (isNaN(d.getTime())) return String(dateStr || '');
    d.setUTCDate(d.getUTCDate() - (parseInt(days, 10) || 0));
    return d.toISOString().slice(0, 10);
}

function formatDayBadge(dateStr) {
    const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00Z');
    if (isNaN(d.getTime())) return { dayNum: '--', monthShort: 'DEC', weekday: '' };
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return {
        dayNum: String(d.getUTCDate()).padStart(2, '0'),
        monthShort: months[d.getUTCMonth()],
        weekday: days[d.getUTCDay()]
    };
}

function decorateTask(t, selectedTaskId) {
    const cal = formatDayBadge(t.WorkDate);
    return {
        ...t,
        dayNum: cal.dayNum,
        monthShort: cal.monthShort,
        weekday: cal.weekday,
        orderByDate: subtractDays(t.WorkDate, t.LeadTimeDays),
        isBooked: Boolean(t.LinkedOrderID),
        isSelected: Number(t.TaskID) === Number(selectedTaskId),
        isCritical: t.Priority === 'Critical',
        isHigh: t.Priority === 'High'
    };
}

function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === ',' && !inQuotes) {
            out.push(cur.trim());
            cur = '';
        } else {
            cur += ch;
        }
    }
    out.push(cur.trim());
    return out;
}

function parseScheduleCsv(csvText) {
    const lines = String(csvText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        if (cols.length < 6) continue;
        const workDate = /^\d{4}-\d{2}-\d{2}$/.test(cols[0]) ? cols[0] : new Date().toISOString().slice(0, 10);
        const taskCode = (cols[1] || `WBS-${100 + i}`).slice(0, 30);
        const constructionTask = (cols[2] || 'Construction Activity').slice(0, 250);
        const categoryKeyword = (cols[3] || '').slice(0, 80);
        const materialKeyword = (cols[4] || constructionTask.split(' ')[0] || 'concrete').slice(0, 120);
        const quantity = Math.max(parseInt(cols[5], 10) || 10, 1);
        const leadTimeDays = Math.max(parseInt(cols[6], 10) || 2, 1);
        const priority = ['Critical', 'High', 'Medium', 'Normal'].includes(cols[7]) ? cols[7] : 'Normal';
        rows.push([workDate, taskCode, constructionTask, categoryKeyword, materialKeyword, quantity, leadTimeDays, priority]);
    }
    return rows;
}

function loadFlightOptionsForTask(task, callback) {
    if (!task) return callback(null, []);
    const matLike = `%${task.MaterialKeyword || ''}%`;
    const catLike = task.CategoryKeyword ? `%${task.CategoryKeyword}%` : '%__NONE__%';

    const primarySQL = `
        SELECT m.MaterialID, m.SupplierID, m.MaterialName,
               ROUND(m.BasePrice, 2) AS BasePrice, m.Photo,
               COALESCE(c.CategoryName, 'General') AS CategoryName,
               COALESCE(s.CompanyName, 'Verified Supplier') AS SupplierName
        FROM MATERIAL_MVP m
        LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
        LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
        WHERE (m.MaterialName LIKE ? OR c.CategoryName LIKE ?)
          AND m.BasePrice > 0
        ORDER BY (CASE WHEN m.MaterialName LIKE ? THEN 0 ELSE 1 END), m.BasePrice ASC
        LIMIT 6`;

    app.connection.execute(primarySQL, [matLike, catLike, matLike], (err, rows) => {
        if (err) return callback(err);
        const finalize = (rawList) => {
            const qty = Number(task.Quantity) || 1;
            const options = (rawList || []).map((m, idx) => {
                const unit = parseFloat(m.BasePrice) || 0;
                const lineTotal = unit * qty;
                const insuranceFee = Math.max(25, lineTotal * 0.05);
                const leadDays = Math.max(1, (Number(task.LeadTimeDays) || 2) - (idx === 1 ? 1 : 0));
                const tierTag = idx === 0
                    ? 'Lowest Fare (Economy)'
                    : (idx === 1 ? 'Fastest Dispatch (Express)' : 'Standard Direct Supply');
                return {
                    ...m,
                    TaskID: task.TaskID,
                    WorkDate: task.WorkDate,
                    Quantity: qty,
                    BasePrice: unit.toFixed(2),
                    EstimatedTotal: lineTotal.toFixed(2),
                    BackupInsuranceFee: insuranceFee.toFixed(2),
                    EstimatedLeadDays: leadDays,
                    tierTag,
                    isBestFare: idx === 0,
                    isExpress: idx === 1
                };
            });
            callback(null, options);
        };

        if (rows && rows.length > 0) {
            return finalize(rows);
        }
        // Fallback: return top 4 competitive catalog items if custom keyword had no exact match
        const fallbackSQL = `
            SELECT m.MaterialID, m.SupplierID, m.MaterialName,
                   ROUND(m.BasePrice, 2) AS BasePrice, m.Photo,
                   COALESCE(c.CategoryName, 'General') AS CategoryName,
                   COALESCE(s.CompanyName, 'Verified Supplier') AS SupplierName
            FROM MATERIAL_MVP m
            LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
            LEFT JOIN COMPANY_MVP s ON m.SupplierID = s.CompanyID
            WHERE m.BasePrice > 0
            ORDER BY m.BasePrice ASC
            LIMIT 4`;
        app.connection.query(fallbackSQL, (fErr, fRows) => {
            if (fErr) return callback(fErr);
            finalize(fRows || []);
        });
    });
}

function computeTaskLowestPrice(task, callback) {
    const matLike = `%${task.MaterialKeyword || ''}%`;
    const catLike = task.CategoryKeyword ? `%${task.CategoryKeyword}%` : '%__NONE__%';
    // Match exact MaterialName keyword first so calendar lowest-fare matches the #1 Economy card 100%
    const exactSQL = `
        SELECT MIN(m.BasePrice) AS minPrice, COUNT(*) AS offerCount
        FROM MATERIAL_MVP m
        WHERE m.MaterialName LIKE ? AND m.BasePrice > 0`;
    app.connection.execute(exactSQL, [matLike], (err, rows) => {
        if (!err && rows && rows[0] && rows[0].minPrice !== null) {
            return callback(parseFloat(rows[0].minPrice) || 0, Number(rows[0].offerCount) || 1);
        }
        const catSQL = `
            SELECT MIN(m.BasePrice) AS minPrice, COUNT(*) AS offerCount
            FROM MATERIAL_MVP m
            LEFT JOIN CATEGORY_PHASE2 c ON m.CategoryID = c.CategoryID
            WHERE c.CategoryName LIKE ? AND m.BasePrice > 0`;
        app.connection.execute(catSQL, [catLike], (cErr, cRows) => {
            if (!cErr && cRows && cRows[0] && cRows[0].minPrice !== null) {
                return callback(parseFloat(cRows[0].minPrice) || 0, Number(cRows[0].offerCount) || 1);
            }
            app.connection.query("SELECT MIN(BasePrice) AS minPrice FROM MATERIAL_MVP WHERE BasePrice > 0", (fErr, fRows) => {
                const p = (!fErr && fRows && fRows[0] && fRows[0].minPrice !== null) ? parseFloat(fRows[0].minPrice) : 25;
                callback(p, 1);
            });
        });
    });
}

function buildMonthlyCalendar(enrichedTasks) {
    const refDateStr = (enrichedTasks && enrichedTasks[0] && enrichedTasks[0].WorkDate)
        ? String(enrichedTasks[0].WorkDate).slice(0, 10)
        : new Date().toISOString().slice(0, 10);
    const parts = refDateStr.split('-').map((n) => parseInt(n, 10));
    const year = parts[0] || 2026;
    const monthIdx = (parts[1] || 12) - 1;
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const monthLabel = `${monthNames[monthIdx]} ${year}`;

    const taskByDate = {};
    (enrichedTasks || []).forEach((t) => {
        const key = String(t.WorkDate).slice(0, 10);
        if (!taskByDate[key]) taskByDate[key] = t;
    });

    const firstDay = new Date(Date.UTC(year, monthIdx, 1));
    const startWeekday = firstDay.getUTCDay(); // 0=Sun..6=Sat
    const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();

    const weeks = [];
    let currentWeek = [];
    for (let i = 0; i < startWeekday; i++) {
        currentWeek.push({ isEmpty: true });
    }
    for (let day = 1; day <= daysInMonth; day++) {
        const iso = `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const task = taskByDate[iso] || null;
        currentWeek.push({
            isEmpty: false,
            dayNum: day,
            isoDate: iso,
            hasTask: Boolean(task),
            task
        });
        if (currentWeek.length === 7) {
            weeks.push(currentWeek);
            currentWeek = [];
        }
    }
    if (currentWeek.length > 0) {
        while (currentWeek.length < 7) currentWeek.push({ isEmpty: true });
        weeks.push(currentWeek);
    }

    return { monthLabel, weeks };
}

function renderSchedulePage(req, res, selectedTaskIdParam = null, toastMsg = null, toastType = 'success') {
    const authUser = getAuthUser(req);
    const SQL = `
        SELECT t.*, o.Status AS LinkedOrderStatus
        FROM PROJECT_SCHEDULE_TASK t
        LEFT JOIN ORDER_MVP o ON t.LinkedOrderID = o.OrderID
        ORDER BY t.WorkDate ASC, t.TaskID ASC`;

    app.connection.query(SQL, (err, rawTasks) => {
        if (err) return sendToastError(res, err);
        const list = rawTasks || [];
        let chosen = null;
        if (selectedTaskIdParam) {
            chosen = list.find((t) => Number(t.TaskID) === Number(selectedTaskIdParam)) || null;
        }
        if (!chosen) {
            chosen = list.find((t) => !t.LinkedOrderID) || list[0] || null;
        }
        const selectedId = chosen ? chosen.TaskID : null;

        // Compute lowest available supplier fare per workday (Google Flights / Skyscanner style!)
        const pricedTasks = [];
        let idx = 0;
        function priceNext() {
            if (idx >= list.length) {
                const totals = pricedTasks.map((t) => t.lowestTotalNum);
                const minTotal = totals.length > 0 ? Math.min(...totals) : 0;
                const maxTotal = totals.length > 0 ? Math.max(...totals) : 1;
                const sumTotal = totals.reduce((a, b) => a + b, 0);
                const avgTotal = totals.length > 0 ? sumTotal / totals.length : 0;
                const span = Math.max(maxTotal - minTotal, 1);

                const tasks = pricedTasks.map((t) => {
                    const ratio = (t.lowestTotalNum - minTotal) / span;
                    const priceLevel = ratio <= 0.33 ? 'low' : (ratio <= 0.68 ? 'mid' : 'high');
                    const barHeightPct = Math.max(22, Math.round((t.lowestTotalNum / Math.max(maxTotal, 1)) * 100));
                    return {
                        ...t,
                        priceLevel,
                        isLowFare: priceLevel === 'low',
                        isMidFare: priceLevel === 'mid',
                        isHighFare: priceLevel === 'high',
                        barHeightPct
                    };
                });

                const cheapestTask = tasks.reduce((best, cur) => (!best || cur.lowestTotalNum < best.lowestTotalNum ? cur : best), null);
                const peakTask = tasks.reduce((top, cur) => (!top || cur.lowestTotalNum > top.lowestTotalNum ? cur : top), null);
                const selectedTask = tasks.find((t) => Number(t.TaskID) === Number(selectedId)) || null;
                const bookedCount = tasks.filter((t) => t.isBooked).length;
                const calendar = buildMonthlyCalendar(tasks);

                const priceStats = {
                    totalBudget: Math.round(sumTotal).toLocaleString('en-US'),
                    avgDailyCost: Math.round(avgTotal).toLocaleString('en-US'),
                    cheapestLabel: cheapestTask ? `${cheapestTask.monthShort} ${cheapestTask.dayNum} ($${cheapestTask.lowestTotalShort})` : '—',
                    peakLabel: peakTask ? `${peakTask.monthShort} ${peakTask.dayNum} ($${peakTask.lowestTotalShort})` : '—'
                };

                return loadFlightOptionsForTask(selectedTask, (oErr, options) => {
                    if (oErr) return sendToastError(res, oErr);
                    renderWithToast(res, 'schedule/index', {
                        authUser,
                        tasks,
                        calendar,
                        priceStats,
                        selectedTask,
                        options,
                        totalTasks: tasks.length,
                        bookedCount,
                        pendingCount: tasks.length - bookedCount
                    }, toastMsg, toastType);
                });
            }

            const raw = list[idx++];
            computeTaskLowestPrice(raw, (minPrice, offerCount) => {
                const dec = decorateTask(raw, selectedId);
                const totalNum = (parseFloat(minPrice) || 0) * (Number(raw.Quantity) || 1);
                pricedTasks.push({
                    ...dec,
                    lowestUnitPrice: Number(minPrice).toFixed(2),
                    lowestTotalNum: totalNum,
                    lowestTotalShort: Math.round(totalNum).toLocaleString('en-US'),
                    offerCount
                });
                priceNext();
            });
        }
        priceNext();
    });
}

// 1. READ Schedule Sync & Flight-Style Booking Calendar
app.get(['/', ''], (req, res) => {
    renderSchedulePage(req, res, req.query.taskId || null);
});

// 2. HTMX Partial: Click a Calendar Date Tile -> Load Flight-Style Supplier Options
app.get('/task/:taskID', (req, res) => {
    const SQL = `
        SELECT t.*, o.Status AS LinkedOrderStatus
        FROM PROJECT_SCHEDULE_TASK t
        LEFT JOIN ORDER_MVP o ON t.LinkedOrderID = o.OrderID
        WHERE t.TaskID = ?`;
    app.connection.execute(SQL, [req.params.taskID], (err, rows) => {
        if (err || !rows || rows.length === 0) return sendToastError(res, err || 'Scheduled task not found.');
        const selectedTask = decorateTask(rows[0], rows[0].TaskID);
        loadFlightOptionsForTask(selectedTask, (oErr, options) => {
            if (oErr) return sendToastError(res, oErr);
            res.render('schedule/dayPanel', {
                selectedTask,
                options
            });
        });
    });
});

// Helper: Replace schedule rows in MySQL inside a transaction
function replaceScheduleTasks(rows, res, onDone) {
    if (!rows || rows.length === 0) {
        return sendToastError(res, 'No valid schedule rows found in CSV. Expected header: WorkDate,TaskCode,ConstructionTask,CategoryKeyword,MaterialKeyword,Quantity,LeadTimeDays,Priority');
    }
    app.connection.getConnection((connErr, conn) => {
        if (connErr) return sendToastError(res, connErr);
        conn.beginTransaction((txErr) => {
            if (txErr) {
                conn.release();
                return sendToastError(res, txErr);
            }
            conn.query("DELETE FROM PROJECT_SCHEDULE_TASK", (dErr) => {
                if (dErr) return conn.rollback(() => { conn.release(); sendToastError(res, dErr); });
                let i = 0;
                function insertNext() {
                    if (i >= rows.length) {
                        return conn.commit((cErr) => {
                            conn.release();
                            if (cErr) return sendToastError(res, cErr);
                            onDone(rows.length);
                        });
                    }
                    conn.execute(
                        "INSERT INTO PROJECT_SCHEDULE_TASK (WorkDate, TaskCode, ConstructionTask, CategoryKeyword, MaterialKeyword, Quantity, LeadTimeDays, Priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        rows[i++],
                        (insErr) => {
                            if (insErr) return conn.rollback(() => { conn.release(); sendToastError(res, insErr); });
                            insertNext();
                        }
                    );
                }
                insertNext();
            });
        });
    });
}

// 3. POST Upload Construction Schedule CSV (express-fileupload)
app.post('/upload', (req, res) => {
    if (!req.files || !req.files.scheduleFile) {
        return sendToastError(res, 'Please choose a .csv construction schedule file before clicking Upload.');
    }
    const fileObj = req.files.scheduleFile;
    const csvText = fileObj.data ? fileObj.data.toString('utf8') : '';
    const parsedRows = parseScheduleCsv(csvText);
    replaceScheduleTasks(parsedRows, res, (count) => {
        renderSchedulePage(req, res, null, `Uploaded "${fileObj.name}" — synced ${count} construction workdays to Flight-Booking Calendar!`);
    });
});

// 4. POST 1-Click Reload Built-In Sample Taipei Tower Construction Schedule CSV
app.post('/load-sample', (req, res) => {
    const samplePath = path.join(__dirname, '..', 'public', 'samples', 'taipei_tower_construction_schedule.csv');
    fs.readFile(samplePath, 'utf8', (err, csvText) => {
        if (err) return sendToastError(res, 'Sample schedule CSV not found.');
        const parsedRows = parseScheduleCsv(csvText);
        replaceScheduleTasks(parsedRows, res, (count) => {
            renderSchedulePage(req, res, null, `Loaded Taipei Tower Sample Schedule (${count} workdays synced)! Click any date on the calendar below.`);
        });
    });
});

// 5. POST Book Material from Calendar ("Book Flight" -> Creates Draft RFQ + Cart Item + Optional Backup Insurance!)
app.post('/book', (req, res) => {
    const authUser = getAuthUser(req);
    const taskId = parseInt(req.body.TaskID, 10);
    const materialId = parseInt(req.body.MaterialID, 10);
    const includeBackup = req.body.includeBackup === '1';

    if (!taskId || !materialId) {
        return sendToastError(res, 'Invalid booking request: missing schedule task or material.');
    }

    const resolveContractor = (cb) => {
        if (authUser && authUser.isContractor && authUser.companyId && authUser.userId) {
            return cb(null, authUser.companyId, authUser.userId);
        }
        const q = `
            SELECT c.CompanyID, u.UserID
            FROM COMPANY_MVP c
            JOIN USER_MVP u ON c.CompanyID = u.CompanyID
            WHERE c.CompanyType = 'Contractor'
            ORDER BY c.CompanyID ASC LIMIT 1`;
        app.connection.query(q, (err, rows) => {
            if (err || !rows || rows.length === 0) return cb(err || 'No Contractor account found.');
            cb(null, rows[0].CompanyID, rows[0].UserID);
        });
    };

    app.connection.execute("SELECT * FROM PROJECT_SCHEDULE_TASK WHERE TaskID = ?", [taskId], (tErr, tRows) => {
        if (tErr || !tRows || tRows.length === 0) return sendToastError(res, tErr || 'Schedule task not found.');
        const task = tRows[0];

        app.connection.execute("SELECT MaterialID, SupplierID, MaterialName, BasePrice FROM MATERIAL_MVP WHERE MaterialID = ?", [materialId], (mErr, mRows) => {
            if (mErr || !mRows || mRows.length === 0) return sendToastError(res, mErr || 'Selected material not found.');
            const mat = mRows[0];

            resolveContractor((cErr, contractorId, userId) => {
                if (cErr) return sendToastError(res, cErr);

                app.connection.getConnection((connErr, conn) => {
                    if (connErr) return sendToastError(res, connErr);
                    conn.beginTransaction((txErr) => {
                        if (txErr) {
                            conn.release();
                            return sendToastError(res, txErr);
                        }

                        conn.execute(
                            "INSERT INTO ORDER_MVP (ContractorID, CreatedBy_UserID, OrderDate, Status) VALUES (?, ?, ?, 'Draft')",
                            [contractorId, userId, task.WorkDate],
                            (oErr, oRes) => {
                                if (oErr) return conn.rollback(() => { conn.release(); sendToastError(res, oErr); });
                                const newOrderId = oRes.insertId;

                                conn.execute(
                                    "INSERT INTO ORDER_ITEM_MVP (OrderID, MaterialID, Quantity, UnitPrice) VALUES (?, ?, ?, ?)",
                                    [newOrderId, mat.MaterialID, task.Quantity, mat.BasePrice],
                                    (iErr) => {
                                        if (iErr) return conn.rollback(() => { conn.release(); sendToastError(res, iErr); });

                                        const finalizeBooking = (backupMsg) => {
                                            conn.execute(
                                                "UPDATE PROJECT_SCHEDULE_TASK SET LinkedOrderID = ? WHERE TaskID = ?",
                                                [newOrderId, taskId],
                                                (uErr) => {
                                                    if (uErr) return conn.rollback(() => { conn.release(); sendToastError(res, uErr); });
                                                    conn.commit((cmErr) => {
                                                        conn.release();
                                                        if (cmErr) return sendToastError(res, cmErr);
                                                        renderSchedulePage(
                                                            req,
                                                            res,
                                                            taskId,
                                                            `Booked ${task.Quantity}x "${mat.MaterialName}" for ${task.WorkDate} -> Created Draft RFQ #${newOrderId}!${backupMsg}`
                                                        );
                                                    });
                                                }
                                            );
                                        };

                                        if (!includeBackup) {
                                            return finalizeBooking('');
                                        }

                                        // Attach Flight-Insurance style Standby Backup Supplier Plan (BACKUP_PLAN_FUTURE)
                                        conn.execute(
                                            "SELECT CompanyID, CompanyName FROM COMPANY_MVP WHERE CompanyType = 'Supplier' AND CompanyID <> 999999999 AND CompanyID <> ? ORDER BY CompanyID ASC LIMIT 1",
                                            [mat.SupplierID],
                                            (bSupErr, bSups) => {
                                                const backupSupId = (!bSupErr && bSups && bSups[0]) ? bSups[0].CompanyID : mat.SupplierID;
                                                const backupSupName = (!bSupErr && bSups && bSups[0]) ? bSups[0].CompanyName : 'Standby Supplier';
                                                const fee = Math.max(25, (parseFloat(mat.BasePrice) || 0) * (Number(task.Quantity) || 1) * 0.05);
                                                const trigger = `Auto-reroute if delivery misses ${task.WorkDate} (${task.TaskCode})`;
                                                conn.execute(
                                                    "INSERT INTO BACKUP_PLAN_FUTURE (PrimaryOrderID, BackupSupplierID, Fee, TriggerCondition, Status) VALUES (?, ?, ?, ?, 'Pending')",
                                                    [newOrderId, backupSupId, fee, trigger],
                                                    (bpErr) => {
                                                        if (bpErr) return conn.rollback(() => { conn.release(); sendToastError(res, bpErr); });
                                                        finalizeBooking(` + Backup Flight Insurance ($${fee.toFixed(2)} via ${backupSupName}) attached!`);
                                                    }
                                                );
                                            }
                                        );
                                    }
                                );
                            }
                        );
                    });
                });
            });
        });
    });
});

module.exports = app;

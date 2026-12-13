//require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());

// 確保 body-parser 容量足夠承載圖片與短影音 Base64
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// 靜態檔案託管 (提供 public 目錄下的前端頁面)
app.use(express.static(path.join(__dirname, 'public')));

// =========================================================================
// 1. 設定 PostgreSQL 連線池 (Database Name: Temple)
// =========================================================================
process.env.PGTZ = 'Asia/Taipei';
const pool = new Pool({
    //host: process.env.PGHOST || 'localhost',
    //port: Number(process.env.PGPORT) || 5432,
    //user: process.env.PGUSER || 'postgres',
    //password: process.env.PGPASSWORD || 'pure0721',
    //database: process.env.PGDATABASE || 'Temple',

    //host: process.env.PGHOST || 'dpg-db3qijnlk1mc73cidcrg-a.singapore-postgres.render.com',
    //port: Number(process.env.PGPORT) || 5432,
    //user: process.env.PGUSER || 'admin',
    //password: process.env.PGPASSWORD || 'pure0721',
    //database: process.env.PGDATABASE || 'temp_db_test',
    //max: 20,
    //idleTimeoutMillis: 30000,
    //connectionTimeoutMillis: 5000,
    //ssl: {
    //    rejectUnauthorized: false
    //}
    // 優先讀取 Render 後台的 DATABASE_URL，本機則回退至完整的 External URL
    connectionString: process.env.DATABASE_URL || 'postgresql://admin:llRILYTeMJ2SuGqbeRjXDrB3Tq9fILU1@dpg-db3qijnlk1mc73cidcrg-a.singapore-postgres.render.com/temple_db_test',
    ssl: {
        rejectUnauthorized: false // 必須設定
    },
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
});

//// 強制設定連線階段為台灣時區
//pool.on('connect', (client) => {
//    client.query("SET TIME ZONE 'Asia/Taipei'");
//});



// =========================================================================
// 2. 初始化資料表結構與預設種子資料
// =========================================================================
async function initDatabase() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        

        // 初始化預設活動
        const evtRes = await client.query('SELECT COUNT(*)::int AS count FROM temple_events');
        
        // 初始化預設帳號
        const userRes = await client.query('SELECT COUNT(*)::int AS count FROM sys_user');
        if (userRes.rows[0].count === 0) {
            const insertUserSql = `INSERT INTO sys_user (user_id, username, password, real_name, role) VALUES ($1, $2, $3, $4, $5)`;
            await client.query(insertUserSql, ['U001', 'admin', 'admin123', '主任委員 (陳大德)', 'ADMIN']);
            await client.query(insertUserSql, ['U002', 'accountant', 'acc123', '會計組長 (林師姐)', 'ACCOUNTANT']);
            await client.query(insertUserSql, ['U003', 'ritual', 'rit123', '科儀法師 (張道長)', 'RITUAL']);
            await client.query(insertUserSql, ['U004', 'volunteer', 'vol123', '服務志工 (黃師兄)', 'VOLUNTEER']);
            console.log('[系統提示] 已初始化 4 組不同角色權限之登入帳號。');
        }

        await client.query('COMMIT');
        console.log('[系統提示] PostgreSQL 資料庫結構檢查就緒！');
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('❌ [資料庫初始化失敗]:', err.message);
    } finally {
        client.release();
    }
}


// =========================================================================
// 物資轉贈發放 API (charity_distribution) - PostgreSQL 版
// =========================================================================

// 1. 取得轉贈發放履歷清單
app.get('/api/charity/distributions', async (req, res) => {
    try {
        const sql = `
            SELECT 
                d.dist_id AS "distId",
                d.event_id AS "eventId",
                d.organization_name AS "organizationName",
                COALESCE(d.contact_person, '') AS "contactPerson",
                COALESCE(d.phone, '') AS phone,
                COALESCE(d.items_summary, '愛心白米平安物資') AS "itemsSummary",
                d.quantity::int AS quantity,
                TO_CHAR(d.dist_date::date, 'YYYY-MM-DD') AS "distDate",
                COALESCE(d.handler, '總務慈善組') AS handler,
                COALESCE(d.memo, '') AS memo,
                COALESCE(d.photo_url, '') AS "photoUrl",
                d.created_at AS "createdAt",
                COALESCE(e.name, '常態普度祈安') AS "eventName"
            FROM charity_distribution d
            LEFT JOIN temple_events e ON d.event_id = e.id
            ORDER BY d.dist_date DESC, d.created_at DESC
        `;
        const { rows } = await pool.query(sql);
        res.json({ success: true, data: rows });
    } catch (err) {
        console.error('讀取轉贈履歷失敗:', err);
        res.status(500).json({ success: false, message: '伺服器讀取轉贈履歷失敗: ' + err.message });
    }
});

// 2. 新增物資轉贈受贈團體紀錄
// POST /api/charity/distribute
app.post('/api/charity/distribute', async (req, res) => {
    try {
        let {
            eventId,
            organizationName,
            contactPerson,
            phone,
            itemsSummary,
            quantity,
            distDate,
            handler,
            memo,
            photoUrl
        } = req.body;

        if (!organizationName || !quantity || Number(quantity) <= 0) {
            return res.status(400).json({ success: false, message: '請提供受贈機構與正確份數！' });
        }

        // 1. 檢查並驗證 eventId 是否存在於 temple_events
        let validEventId = eventId;
        const checkEventRes = await pool.query('SELECT id FROM temple_events WHERE id = $1', [validEventId]);

        if (checkEventRes.rows.length === 0) {
            // 如果查無此 eventId，嘗試抓取最新的一場活動當作預設關聯
            const latestEventRes = await pool.query('SELECT id FROM temple_events ORDER BY solar_date DESC LIMIT 1');
            if (latestEventRes.rows.length > 0) {
                validEventId = latestEventRes.rows[0].id;
                console.warn(`[轉贈派發] 原 eventId "${eventId}" 不存在，已自動對應至最新活動 "${validEventId}"`);
            } else {
                // 如果 temple_events 完全是空的，先建立一筆常態法會以滿足外鍵
                const defaultEvtId = 'EVT-DEFAULT';
                await pool.query(`
                    INSERT INTO temple_events (id, name, hall, solar_date, status, description)
                    VALUES ($1, '常態信眾愛心物資普施', '大殿', CURRENT_DATE::text, 'OPEN', '年度常態愛心捐贈物資統籌專用')
                    ON CONFLICT (id) DO NOTHING
                `, [defaultEvtId]);
                validEventId = defaultEvtId;
            }
        }

        const distId = `DIS-${Date.now().toString().slice(-8)}`;
        const today = distDate || new Date().toISOString().split('T')[0];

        const insertSql = `
            INSERT INTO charity_distribution (
                dist_id, event_id, organization_name, contact_person,
                phone, items_summary, quantity, dist_date,
                handler, memo, photo_url
            ) VALUES (
                $1, $2, $3, $4,
                $5, $6, $7, $8::date,
                $9, $10, $11
            )
        `;

        await pool.query(insertSql, [
            distId,
            validEventId,
            organizationName.trim(),
            contactPerson ? contactPerson.trim() : '',
            phone ? phone.trim() : '',
            itemsSummary ? itemsSummary.trim() : '愛心白米平安物資',
            parseInt(quantity, 10),
            today,
            handler || '總務慈善組',
            memo ? memo.trim() : '',
            photoUrl || ''
        ]);

        res.json({ success: true, message: '轉贈登記成功！', distId });
    } catch (err) {
        console.error('新增轉贈紀錄失敗:', err);
        res.status(500).json({ success: false, message: '伺服器寫入失敗: ' + err.message });
    }
});

// =========================================================================
// API: 取得特定法會的信眾捐贈人清單 (GET /api/charity/donors/:eventId)
// =========================================================================
app.get('/api/charity/donors/:eventId', async (req, res) => {
    try {
        const { eventId } = req.params;

        const sql = `
            SELECT 
                reg_id AS "regId",
                name AS "applicantName",
                name AS "name",
                COALESCE(phone, '') AS "contactPhone",
                COALESCE(phone, '') AS "phone",
                COALESCE(target_name, '') AS "targetName",
                COALESCE(seats, 1)::int AS seats,
                amount::float AS amount,
                COALESCE(pay_status, 'PENDING') AS "payStatus",
                COALESCE(receipt_no, '') AS "receiptNo",
                TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI:SS') AS "createdAt"
            FROM event_roster
            WHERE event_id = $1 
              AND offering = 'DONATE_CHARITY'
              AND pay_status != 'CANCELLED'
            ORDER BY created_at DESC
        `;

        const { rows } = await pool.query(sql, [eventId]);
        res.json({ success: true, data: rows });
    } catch (err) {
        console.error('[讀取信眾捐贈人名單失敗]:', err.message);
        res.status(500).json({ success: false, message: '伺服器讀取捐贈名單失敗: ' + err.message });
    }
});
// 3. 修改受贈派發記錄
app.put('/api/charity/distribute/:distId', async (req, res) => {
    try {
        const { distId } = req.params;
        const {
            organizationName,
            contactPerson,
            phone,
            itemsSummary,
            quantity,
            distDate,
            handler,
            memo,
            photoUrl
        } = req.body;

        if (!organizationName || !quantity || Number(quantity) <= 0) {
            return res.status(400).json({ success: false, message: '請提供受贈單位與正確份數' });
        }

        const updateSql = `
            UPDATE charity_distribution 
            SET organization_name = $1,
                contact_person = $2,
                phone = $3,
                items_summary = $4,
                quantity = $5,
                dist_date = $6::date,
                handler = $7,
                memo = $8,
                photo_url = COALESCE($9, photo_url)
            WHERE dist_id = $10
        `;

        const result = await pool.query(updateSql, [
            organizationName.trim(),
            contactPerson ? contactPerson.trim() : '',
            phone ? phone.trim() : '',
            itemsSummary ? itemsSummary.trim() : '愛心白米平安物資',
            parseInt(quantity, 10),
            distDate || new Date().toISOString().split('T')[0],
            handler || '總務慈善組',
            memo ? memo.trim() : '',
            photoUrl !== undefined ? photoUrl : null,
            distId
        ]);

        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, message: '查無此派送記錄' });
        }

        res.json({ success: true, message: '派發記錄已成功更新！' });
    } catch (err) {
        console.error('更新轉贈紀錄失敗:', err);
        res.status(500).json({ success: false, message: '伺服器更新失敗: ' + err.message });
    }
});

// =========================================================================
// API: 取得各活動物資捐贈與派發統計清單 (GET /api/charity/summary)
// =========================================================================
app.get('/api/charity/summary', async (req, res) => {
    try {
        // 1. 從 temple_events 與 event_roster 統計各法會信眾登記代捐的總份數 (offering = 'DONATE_CHARITY')
        // 注意：PostgreSQL 嚴格要求非聚合欄位 (e.name, e.solar_date) 必須加入 GROUP BY
        const eventSummariesSql = `
            SELECT 
                e.id AS event_id, 
                e.name AS event_name, 
                e.solar_date,
                COALESCE(SUM(r.seats), 0)::int AS total_donated_seats
            FROM temple_events e
            LEFT JOIN event_roster r 
                ON e.id = r.event_id 
               AND r.offering = 'DONATE_CHARITY' 
               AND r.pay_status != 'CANCELLED'
            GROUP BY e.id, e.name, e.solar_date
            ORDER BY e.solar_date DESC
        `;
        const eventSummariesRes = await pool.query(eventSummariesSql);
        const eventSummaries = eventSummariesRes.rows;

        // 2. 從 charity_distribution 統計已轉贈派發的總份數
        let distributedMap = {};
        try {
            const distSql = `
                SELECT 
                    event_id, 
                    COALESCE(SUM(quantity), 0)::int AS distributed_total
                FROM charity_distribution
                GROUP BY event_id
            `;
            const distRes = await pool.query(distSql);
            distRes.rows.forEach(row => {
                distributedMap[row.event_id] = Number(row.distributed_total) || 0;
            });
        } catch (e) {
            console.warn('[Charity Summary] charity_distribution 查無派發紀錄或資料表尚未建立');
        }

        // 3. 計算各活動在庫剩餘量
        const result = eventSummaries.map(evt => {
            const total = Number(evt.total_donated_seats || 0);
            const delivered = Number(distributedMap[evt.event_id] || 0);
            return {
                eventId: evt.event_id,
                eventName: evt.event_name,
                solarDate: evt.solar_date,
                totalDonated: total,
                totalDistributed: delivered,
                remainingStock: Math.max(0, total - delivered)
            };
        });

        res.json({ success: true, data: result });
    } catch (err) {
        console.error('[Charity Summary API 錯誤]:', err.message);
        res.status(500).json({ success: false, message: '讀取物資統計失敗: ' + err.message });
    }
});

// 公庫收支日記帳
// 公庫收支日記帳
app.get('/api/ledger', async (req, res) => {
    console.error('讀取公庫日記帳:');
    try {
        const sql = `
            SELECT 
                record_no AS "recordNo",
                entry_type AS "entryType",
                category,
                title,
                COALESCE(party_name, '') AS "partyName",
                COALESCE(phone, '') AS phone,
                COALESCE(amount, 0)::float AS amount,
                COALESCE(payment_method, 'CASH') AS "paymentMethod",
                COALESCE(tax_deductible, 0) AS "taxDeductible",
                COALESCE(id_number, '') AS "idNumber",
                COALESCE(invoice_no, '') AS "invoiceNo",
                COALESCE(handler, '') AS handler,
                COALESCE(memo, '') AS memo,
                COALESCE(entry_date, '') AS "entryDate",
                created_at AS "createdAt"
            FROM finance_ledger
            ORDER BY entry_date DESC, created_at DESC
        `;
        const { rows } = await pool.query(sql);
        res.json({ success: true, data: rows });
        console.error(res);
    } catch (err) {
        console.error('讀取公庫日記帳失敗:', err);
        res.status(500).json({ success: false, message: '資料庫讀取失敗: ' + err.message });
    }
});

// =========================================================================
// 公告管理 API (PostgreSQL 版)
// =========================================================================

// 3. API: 讀取所有公告 (置頂優先，依發布日期降序)
app.get('/api/announcements', async (req, res) => {
    try {
        const sql = `
            SELECT 
                id,
                title,
                category,
                content,
                is_pinned,
                publisher,
                publish_date,
                created_at
            FROM temple_announcement 
            ORDER BY is_pinned DESC, publish_date DESC, created_at DESC
        `;
        const result = await pool.query(sql);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('讀取公告清單失敗:', err);
        res.status(500).json({ success: false, message: '伺服器讀取公告失敗: ' + err.message });
    }
});

// 4. API: 新增公告
app.post('/api/announcements', async (req, res) => {
    try {
        const { title, category, content, isPinned, publisher } = req.body;
        if (!title || !content) {
            return res.status(400).json({ success: false, message: '請填寫公告標題與內容' });
        }

        const id = `ANN-${Date.now().toString().slice(-6)}`;
        const today = new Date().toISOString().split('T')[0];

        const sql = `
            INSERT INTO temple_announcement (id, title, category, content, is_pinned, publisher, publish_date)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        `;
        await pool.query(sql, [
            id,
            title.trim(),
            category || '一般通告',
            content.trim(),
            isPinned ? 1 : 0,
            publisher || '執事會',
            today
        ]);

        res.json({ success: true, message: '公告發布成功', id });
    } catch (err) {
        console.error('發布公告失敗:', err);
        res.status(500).json({ success: false, message: '伺服器寫入公告失敗: ' + err.message });
    }
});

// 5. API: 刪除公告
app.delete('/api/announcements/:id', async (req, res) => {
    try {
        const sql = 'DELETE FROM temple_announcement WHERE id = $1';
        const result = await pool.query(sql, [req.params.id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, message: '查無該筆公告或已刪除' });
        }

        res.json({ success: true, message: '公告已刪除' });
    } catch (err) {
        console.error('刪除公告失敗:', err);
        res.status(500).json({ success: false, message: '伺服器刪除失敗: ' + err.message });
    }
});
// =========================================================================
// 3. 信眾人員與家戶主檔 API (CRM)
// =========================================================================

// 取得家戶與眷屬列表
app.get('/api/households', async (req, res) => {
    try {
        const householdsRes = await pool.query('SELECT * FROM family_household ORDER BY created_at DESC');
        const membersRes = await pool.query('SELECT * FROM believer_member ORDER BY created_at ASC');

        const households = householdsRes.rows;
        const members = membersRes.rows;

        const data = households.map(h => {
            const mList = members.filter(m => m.family_code === h.family_code);
            const headMember = mList.find(m => m.relationship === '戶長') || {};

            return {
                familyCode: h.family_code,
                name: h.head_name,
                phone: h.phone,
                address: h.address,
                birthdate: headMember.birthdate || '',
                zodiac: headMember.zodiac || '',
                idNumber: headMember.id_number || '',
                members: mList.map(m => ({
                    id: m.member_id,
                    name: m.name,
                    relationship: m.relationship,
                    phone: m.phone,
                    birthdate: m.birthdate,
                    zodiac: m.zodiac,
                    idNumber: m.id_number
                }))
            };
        });
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 新增家戶
app.post('/api/households', async (req, res) => {
    const { familyCode, name, phone, address, birthdate, zodiac, idNumber } = req.body;
    if (!familyCode || !name || !phone || !address) {
        return res.status(400).json({ success: false, message: '請完整填寫家戶代號、姓名、電話與地址' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        await client.query(`
            INSERT INTO family_household (family_code, head_name, phone, address)
            VALUES ($1, $2, $3, $4)
        `, [familyCode.trim(), name.trim(), phone.trim(), address.trim()]);

        const memberId = `M${Date.now().toString().slice(-6)}`;
        await client.query(`
            INSERT INTO believer_member (member_id, family_code, name, relationship, phone, birthdate, zodiac, id_number)
            VALUES ($1, $2, $3, '戶長', $4, $5, $6, $7)
        `, [memberId, familyCode.trim(), name.trim(), phone.trim(), birthdate || null, zodiac || null, idNumber || null]);

        await client.query('COMMIT');
        res.json({ success: true, message: '家戶建立成功' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 修改家戶主檔與戶長資料
app.put('/api/households/:familyCode', async (req, res) => {
    const { familyCode } = req.params;
    const { name, phone, address, birthdate, zodiac, idNumber } = req.body;

    if (!name || !phone || !address) {
        return res.status(400).json({ success: false, message: '戶長大名、電話與地址為必填項目！' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. 更新主表
        const hRes = await client.query(`
            UPDATE family_household
            SET head_name = $1, phone = $2, address = $3
            WHERE family_code = $4
        `, [name.trim(), phone.trim(), address.trim(), familyCode]);

        if (hRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: '查無該家戶資料' });
        }

        // 2. 更新或補齊該戶的「戶長」明細
        const mRes = await client.query(`
            UPDATE believer_member
            SET name = $1, phone = $2, birthdate = $3, zodiac = $4, id_number = $5
            WHERE family_code = $6 AND relationship = '戶長'
        `, [name.trim(), phone.trim(), birthdate || null, zodiac || null, idNumber || null, familyCode]);

        if (mRes.rowCount === 0) {
            const memberId = `M${Date.now().toString().slice(-6)}`;
            await client.query(`
                INSERT INTO believer_member (member_id, family_code, name, relationship, phone, birthdate, zodiac, id_number)
                VALUES ($1, $2, $3, '戶長', $4, $5, $6, $7)
            `, [memberId, familyCode, name.trim(), phone.trim(), birthdate || null, zodiac || null, idNumber || null]);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: '家戶主檔更新成功！' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: '更新失敗: ' + err.message });
    } finally {
        client.release();
    }
});

// 增列同戶眷屬成員
app.post('/api/members', async (req, res) => {
    try {
        const { familyCode, name, relationship, phone, birthdate, zodiac, idNumber } = req.body;
        if (!familyCode || !name) {
            return res.status(400).json({ success: false, message: '家戶代號與姓名為必填' });
        }

        const memberId = `M${Date.now().toString().slice(-6)}`;
        await pool.query(`
            INSERT INTO believer_member (member_id, family_code, name, relationship, phone, birthdate, zodiac, id_number)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [memberId, familyCode.trim(), name.trim(), relationship || '家眷', phone || null, birthdate || null, zodiac || null, idNumber || null]);

        res.json({ success: true, message: '眷屬增列成功', memberId });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 修改單一眷屬成員資料
app.put('/api/members/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { name, relationship, phone, birthdate, zodiac, idNumber } = req.body;

        if (!name) {
            return res.status(400).json({ success: false, message: '成員姓名為必填！' });
        }

        const result = await pool.query(`
            UPDATE believer_member
            SET name = $1, relationship = $2, phone = $3, birthdate = $4, zodiac = $5, id_number = $6
            WHERE member_id = $7
        `, [name.trim(), relationship || '家眷', phone || null, birthdate || null, zodiac || null, idNumber || null, id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, message: '查無該成員資料' });
        }

        res.json({ success: true, message: '眷屬資料已成功更新！' });
    } catch (err) {
        res.status(500).json({ success: false, message: '更新失敗: ' + err.message });
    }
});

// 供法會登記時直接讀取信眾 CRM 全表清單
app.get('/api/believers', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT 
                bm.member_id AS id,
                bm.name,
                bm.relationship,
                COALESCE(bm.phone, fh.phone, '') AS phone,
                bm.family_code AS "familyCode",
                COALESCE(fh.address, '') AS address
            FROM believer_member bm
            LEFT JOIN family_household fh ON bm.family_code = fh.family_code
            ORDER BY bm.created_at DESC
        `);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 4. 年度法會與報名管理 (temple_events & event_roster)
// =========================================================================

// 取得活動列表（統計已報名席次）
app.get('/api/events', async (req, res) => {
    try {
        const sql = `
            SELECT 
                e.*,
                COALESCE(SUM(r.seats), 0)::int AS "currentQuota"
            FROM temple_events e
            LEFT JOIN event_roster r ON e.id = r.event_id AND r.pay_status != 'CANCELLED'
            GROUP BY e.id
            ORDER BY e.solar_date DESC
        `;
        const { rows } = await pool.query(sql);
        const data = rows.map(r => ({
            id: r.id,
            name: r.name,
            hall: r.hall,
            solarDate: r.solar_date,
            lunarDate: r.lunar_date,
            fee: Number(r.fee),
            maxQuota: Number(r.max_quota),
            currentQuota: Number(r.currentQuota),
            status: r.status,
            description: r.description,
            feedbacks: typeof r.feedbacks === 'string' ? JSON.parse(r.feedbacks) : (r.feedbacks || [])
        }));
        res.json({ success: true, data });
    } catch (e) {
        res.status(500).json({ success: false, message: '載入活動失敗: ' + e.message });
    }
});

// 建立新活動（權限限制：ADMIN, RITUAL）
app.post('/api/events', async (req, res) => {
    try {
        const { id, name, hall, solarDate, lunarDate, fee, maxQuota, status, description, role } = req.body;
        if (!['ADMIN', 'RITUAL'].includes(role)) {
            return res.status(403).json({ success: false, message: '權限不足！僅限主委與法會科儀組長可規劃新活動。' });
        }
        await pool.query(`
            INSERT INTO temple_events (id, name, hall, solar_date, lunar_date, fee, max_quota, status, description)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `, [id, name, hall, solarDate, lunarDate, Number(fee), Number(maxQuota), status, description]);

        res.json({ success: true, message: '活動發布成功' });
    } catch (e) {
        res.status(500).json({ success: false, message: '建立活動失敗: ' + e.message });
    }
});

// 信眾報名登記
app.post('/api/events/register', async (req, res) => {
    const client = await pool.connect();
    try {
        const { eventId, applicantName, contactPhone, category, targetName, seats, offering } = req.body;

        await client.query('BEGIN');

        // 鎖定活動資料防止超額登記
        const evtRes = await client.query('SELECT * FROM temple_events WHERE id = $1 FOR UPDATE', [eventId]);
        const evt = evtRes.rows[0];
        if (!evt) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: '找不到該活動' });
        }

        const quotaRes = await client.query(
            "SELECT COALESCE(SUM(seats), 0)::int AS used FROM event_roster WHERE event_id = $1 AND pay_status != 'CANCELLED'",
            [eventId]
        );
        if (quotaRes.rows[0].used + Number(seats) > Number(evt.max_quota)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: '登記席次超過本次法會上限！' });
        }

        const regId = `REG-${Date.now().toString().slice(-6)}`;
        const totalAmount = Number(evt.fee) * Number(seats);

        await client.query(`
            INSERT INTO event_roster (reg_id, event_id, name, phone, category, target_name, seats, amount, offering, pay_status)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')
        `, [regId, eventId, applicantName, contactPhone, category, targetName, Number(seats), totalAmount, offering]);

        await client.query('COMMIT');
        res.json({ success: true, message: '報名登記成功！請靜候會計核銷入帳。', regId });
    } catch (e) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: '報名登記失敗: ' + e.message });
    } finally {
        client.release();
    }
});

// 取得指定活動之參加人員名冊
app.get('/api/events/:eventId/roster', async (req, res) => {
    const { eventId } = req.params;
    try {
        const sql = `
            SELECT 
                reg_id AS "regId",
                event_id AS "eventId",
                COALESCE(name, '') AS name,
                COALESCE(phone, '') AS phone,
                COALESCE(category, '闔家祈安消災') AS category,
                COALESCE(target_name, '') AS "targetName",
                COALESCE(seats, 1) AS seats,
                COALESCE(amount, 0)::float AS amount,
                COALESCE(offering, 'DONATE_CHARITY') AS offering,
                COALESCE(pay_status, 'PENDING') AS pay_status,
                COALESCE(receipt_no, '') AS receipt_no,
                verified_by,
                created_at AS "createdAt"
            FROM event_roster 
            WHERE event_id = $1
            ORDER BY created_at DESC
        `;
        const { rows } = await pool.query(sql, [eventId]);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: '資料庫讀取失敗: ' + err.message });
    }
});

// 會計收費核銷入帳
//app.patch('/api/events/roster/:regId/verify-pay', async (req, res) => {
//    try {
//        const { role, verifiedBy } = req.body;
//        if (!['ACCOUNTANT', 'ADMIN'].includes(role)) {
//            return res.status(403).json({ success: false, message: '權限不足！收費核定僅限會計出納人員操作。' });
//        }

//        const receiptNo = `REC-${Date.now().toString().slice(-6)}`;
//        const result = await pool.query(`
//            UPDATE event_roster 
//            SET pay_status = 'PAID',
//                receipt_no = $1,
//                verified_by = $2,
//                verified_at = CURRENT_TIMESTAMP
//            WHERE reg_id = $3 AND pay_status = 'PENDING'
//        `, [receiptNo, verifiedBy || '會計組', req.params.regId]);

//        if (result.rowCount === 0) {
//            return res.status(400).json({ success: false, message: '該紀錄已收費核銷或查無此筆資料' });
//        }
//        res.json({ success: true, message: `收費核定成功！開立收據：${receiptNo}` });
//    } catch (e) {
//        res.status(500).json({ success: false, message: '核定失敗: ' + e.message });
//    }
//});

// =========================================================================
// 法會收費核銷 API：同步寫入 finance_records
// =========================================================================

app.patch('/api/events/roster/:regId/verify-pay', async (req, res) => {
    const { regId } = req.params;
    const { role, verifiedBy } = req.body || {};

    console.log(`[核銷請求] 收到 regId: ${regId}, 操作者: ${verifiedBy}, 角色: ${role}`);

    // 權限防護：未帶角色或非會計/管理員時拒絕
    const userRole = (role || '').toUpperCase();
    if (!['ACCOUNTANT', 'ADMIN'].includes(userRole)) {
        return res.status(403).json({
            success: false,
            message: '權限不足！收費核銷僅限會計執事（ACCOUNTANT）或管理員（ADMIN）操作。'
        });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. 單表鎖定查詢：避免 JOIN 造成的 FOR UPDATE 鎖定別名語法問題
        const rosterSql = `
            SELECT 
                reg_id,
                event_id,
                name AS applicant_name,
                phone,
                category,
                seats,
                amount::float AS amount,
                pay_status
            FROM event_roster
            WHERE reg_id = $1
            FOR UPDATE
        `;
        const rosterRes = await client.query(rosterSql, [regId]);

        if (rosterRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: '查無該筆法會登記紀錄！' });
        }

        const record = rosterRes.rows[0];
        if (record.pay_status === 'PAID') {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: '此筆登記已完成收費核銷，請勿重複開單！' });
        }
        if (record.pay_status === 'CANCELLED') {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: '此筆登記已取消，無法進行收費！' });
        }

        // 2. 獨立查詢法會活動名稱 (若查無則備用名稱)
        let eventName = '法會祈安植福';
        try {
            const evtRes = await client.query('SELECT name FROM temple_events WHERE id = $1', [record.event_id]);
            if (evtRes.rows.length > 0) {
                eventName = evtRes.rows[0].name;
            }
        } catch (e) {
            console.warn('[法會活動名稱查詢跳過]:', e.message);
        }

        // 3. 產生單號與收據號
        const timestamp = Date.now().toString();
        const receiptNo = `REC-${timestamp.slice(-6)}`;
        const txNo = `TX-EVT-${timestamp.slice(-8)}`;
        const today = new Date().toISOString().slice(0, 10);
        const verifier = verifiedBy || '會計組';

        // 4. 更新 event_roster 狀態為 PAID
        await client.query(`
            UPDATE event_roster
            SET pay_status = 'PAID',
                receipt_no = $1,
                verified_by = $2,
                verified_at = CURRENT_TIMESTAMP
            WHERE reg_id = $3
        `, [receiptNo, verifier, regId]);

        // 5. 同步寫入 finance_records
        const memoStr = `法會護持款：${eventName}（${record.category || '闔家祈安'} 共 ${record.seats || 1} 席）`;

        await client.query(`
            INSERT INTO finance_records (
                tx_no,
                tx_type,
                category,
                amount,
                payment_method,
                source_module,
                source_ref_id,
                payer_name,
                receipt_no,
                handled_by,
                memo,
                tx_date,
                created_at
            ) VALUES (
                $1,
                'INCOME',
                '法會科儀功德金',
                $2,
                'CASH',
                'EVENT',
                $3,
                $4,
                $5,
                $6,
                $7,
                $8::date,
                CURRENT_TIMESTAMP
            )
        `, [
            txNo,
            Number(record.amount) || 0,
            regId,
            record.applicant_name,
            receiptNo,
            verifier,
            memoStr,
            today
        ]);

        await client.query('COMMIT');

        console.log(`[法會核銷完成] 單號: ${regId} | 金額: ${record.amount} | 收據: ${receiptNo}`);

        res.json({
            success: true,
            message: `收費核定成功！已同步登入公庫財務日記帳，開立收據：${receiptNo}`,
            data: {
                regId,
                receiptNo,
                txNo,
                amount: record.amount
            }
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('❌ [法會核銷 SQL 例外]:', err.message);
        res.status(500).json({ success: false, message: '核銷資料庫寫入失敗: ' + err.message });
    } finally {
        client.release();
    }
});

// 查詢活動回饋清單
app.get('/api/events/:id/feedbacks', async (req, res) => {
    try {
        const { id } = req.params;
        const teRes = await pool.query('SELECT feedbacks FROM temple_events WHERE id = $1', [id]);
        if (teRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: '查無該活動紀錄' });
        }

        const rawFeedbacks = teRes.rows[0].feedbacks;
        const list = typeof rawFeedbacks === 'string' ? JSON.parse(rawFeedbacks) : (rawFeedbacks || []);
        res.json({ success: true, data: list });
    } catch (err) {
        res.status(500).json({ success: false, message: '伺服器讀取回饋異常' });
    }
});

// 儲存信眾對活動的回饋
app.post('/api/events/feedback', async (req, res) => {
    try {
        const { eventId, author, rating, comment, youtubeUrl, youtubeId, mediaUrl } = req.body;
        if (!eventId || !author || !comment) {
            return res.status(400).json({ success: false, message: '請填寫完整姓名與回饋內容' });
        }

        const newFeedback = {
            author: author.trim(),
            rating: Number(rating) || 5,
            date: new Date().toISOString().split('T')[0],
            comment: comment.trim(),
            youtubeUrl: youtubeUrl || '',
            youtubeId: youtubeId || '',
            mediaUrl: mediaUrl || ''
        };

        const teRes = await pool.query('SELECT feedbacks FROM temple_events WHERE id = $1', [eventId]);
        if (teRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: '查無此活動' });
        }

        const current = teRes.rows[0].feedbacks;
        const feedbacks = typeof current === 'string' ? JSON.parse(current) : (current || []);
        feedbacks.unshift(newFeedback);

        await pool.query('UPDATE temple_events SET feedbacks = $1::jsonb WHERE id = $2', [
            JSON.stringify(feedbacks),
            eventId
        ]);

        res.json({ success: true, message: '回饋登錄成功' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 取消法會報名
app.delete('/api/events/register/:regId', async (req, res) => {
    const { regId } = req.params;
    try {
        const result = await pool.query('DELETE FROM event_roster WHERE reg_id = $1', [regId]);
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, message: '查無此筆報名紀錄' });
        }
        res.json({ success: true, message: '已取消該筆報名登記並釋回席次' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 5. 點燈模組 API
// =========================================================================
// --- [A] 點燈類別與燈位數量維護 ---
app.get('/api/settings/lantern-configs', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT 
                c.type_code,
                c.type_name,
                c.hall_name,
                c.default_fee::float AS default_fee,
                c.total_capacity,
                c.is_enabled,
                (SELECT COUNT(*)::int FROM lantern_seat s WHERE s.seat_code LIKE c.type_code || '-%') AS actual_seats,
                (SELECT COUNT(*)::int FROM lantern_seat s WHERE s.seat_code LIKE c.type_code || '-%' AND s.status = 'OCCUPIED') AS occupied_seats
            FROM lantern_config c
        `);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/settings/lantern-configs', async (req, res) => {
    const client = await pool.connect(); // 取得專屬連線以進行 Transaction
    try {
        const { typeCode, typeName, hallName, defaultFee, totalCapacity, isEnabled } = req.body;
        if (!typeCode || !typeName || !totalCapacity) {
            return res.status(400).json({ success: false, message: '類別代碼、名稱與數量為必填' });
        }

        const code = typeCode.toUpperCase().trim();
        const capacity = Number(totalCapacity);
        const fee = Number(defaultFee) || 600;
        const currentYear = new Date().getFullYear(); // 取得當前年度

        await client.query('BEGIN'); // 開啟交易 (對應原本的 db.transaction)

        // 1. 寫入或更新設定檔 (PostgreSQL 的 UPSERT 語法)
        await client.query(`
            INSERT INTO lantern_config (type_code, type_name, hall_name, default_fee, total_capacity, is_enabled)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (type_code) DO UPDATE SET
                type_name = EXCLUDED.type_name,
                hall_name = EXCLUDED.hall_name,
                default_fee = EXCLUDED.default_fee,
                total_capacity = EXCLUDED.total_capacity,
                is_enabled = EXCLUDED.is_enabled
        `, [code, typeName, hallName || '凌霄寶殿', fee, capacity, isEnabled ? 1 : 0]);

        // 2. 動態檢查並補足燈位資料表中的燈位數量
        const countRes = await client.query(
            'SELECT COUNT(*)::int AS count FROM lantern_seat WHERE seat_code LIKE $1 AND lantern_year = $2',
            [`${code}-%`, currentYear]
        );
        const currentCount = countRes.rows[0].count;

        if (capacity > currentCount) {
            const insertSeatSql = `
                INSERT INTO lantern_seat (seat_code, lantern_year, hall_name, seat_label, status, fee)
                VALUES ($1, $2, $3, $4, 'AVAILABLE', $5)
                ON CONFLICT (seat_code, lantern_year) DO NOTHING
            `;
            for (let i = currentCount + 1; i <= capacity; i++) {
                const num = i.toString().padStart(3, '0');
                await client.query(insertSeatSql, [
                    `${code}-${num}`,
                    currentYear,
                    hallName || '凌霄寶殿',
                    `${typeName.slice(0, 2)}${num}`,
                    fee
                ]);
            }
        }

        await client.query('COMMIT'); // 提交交易
        res.json({ success: true, message: '點燈規格與燈位矩陣更新成功' });
    } catch (err) {
        await client.query('ROLLBACK'); // 若有錯誤則復原
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release(); // 釋放連線回連線池
    }
});

// --- [A-2] 刪除指定點燈類別與關聯的空燈位 ---
app.delete('/api/settings/lantern-configs/:typeCode', async (req, res) => {
    const client = await pool.connect();
    try {
        const { typeCode } = req.params;
        const code = typeCode.toUpperCase().trim();

        await client.query('BEGIN'); // 開啟交易

        // 1. 嚴格檢查防呆：是否有已安奉的燈位
        const checkRes = await client.query(`
            SELECT COUNT(*)::int AS count 
            FROM lantern_seat 
            WHERE seat_code LIKE $1 AND status = 'OCCUPIED'
        `, [`${code}-%`]);

        if (checkRes.rows[0].count > 0) {
            throw new Error(`該點燈類別目前還有 ${checkRes.rows[0].count} 盞燈位已被信眾安奉，為保障信眾權益，無法刪除此規格！請先將相關燈位退單。`);
        }

        // 2. 刪除關聯的空燈位
        await client.query('DELETE FROM lantern_seat WHERE seat_code LIKE $1', [`${code}-%`]);

        // 3. 刪除規格檔
        const result = await client.query('DELETE FROM lantern_config WHERE type_code = $1', [code]);

        if (result.rowCount === 0) {
            throw new Error('查無此點燈規格代碼');
        }

        await client.query('COMMIT');
        res.json({ success: true, message: `點燈規格「${code}」與其關聯的空燈位已成功刪除！` });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(400).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

// 一鍵依指定年度，為所有啟用的點燈類別建立完整燈位資料
app.post('/api/settings/lantern-configs/generate-year', async (req, res) => {
    const client = await pool.connect();
    try {
        const { year, overwrite } = req.body;
        const targetYear = parseInt(year, 10);

        if (!targetYear || targetYear < 2000 || targetYear > 2100) {
            return res.status(400).json({ success: false, message: '請提供有效的民國/西元年度' });
        }

        // 1. 取得所有啟用的點燈類別規格
        const activeRes = await client.query('SELECT * FROM lantern_config WHERE is_enabled = 1');
        const activeConfigs = activeRes.rows;
        if (!activeConfigs || activeConfigs.length === 0) {
            return res.status(400).json({ success: false, message: '目前無任何啟用的點燈類別規格，請先建立或啟用規格！' });
        }

        // 2. 檢查該年度既有燈位數
        const existRes = await client.query('SELECT COUNT(*)::int AS cnt FROM lantern_seat WHERE lantern_year = $1', [targetYear]);
        const existCount = existRes.rows[0].cnt;

        if (existCount > 0 && !overwrite) {
            return res.status(409).json({
                success: false,
                alreadyExists: true,
                message: `${targetYear} 年度目前已有 ${existCount} 筆燈位紀錄。若要補齊缺漏或重新重置，請點選確認進行補齊。`
            });
        }

        let generatedTotal = 0;

        // 3. 使用交易批量插入
        await client.query('BEGIN');

        const insertSeatSql = `
            INSERT INTO lantern_seat (seat_code, lantern_year, hall_name, seat_label, status, fee)
            VALUES ($1, $2, $3, $4, 'AVAILABLE', $5)
            ON CONFLICT (seat_code, lantern_year) DO NOTHING
        `;

        for (const cfg of activeConfigs) {
            const capacity = Number(cfg.total_capacity) || 32;
            const fee = Number(cfg.default_fee) || 600;

            for (let i = 1; i <= capacity; i++) {
                const num = i.toString().padStart(3, '0');
                const seatCode = `${cfg.type_code}-${num}`;
                const seatLabel = `${cfg.type_name.slice(0, 2)}${num}`;

                const result = await client.query(insertSeatSql, [seatCode, targetYear, cfg.hall_name, seatLabel, fee]);
                // 如果是新插入的，rowCount 會是 1；如果是遇到衝突忽略的，rowCount 會是 0
                if (result.rowCount > 0) {
                    generatedTotal++;
                }
            }
        }

        await client.query('COMMIT');

        console.log(`[點燈年度初始化] 已為 ${targetYear} 年度成功產生/補齊 ${generatedTotal} 盞燈位。`);

        res.json({
            success: true,
            message: `【${targetYear} 年度】燈位矩陣建立完成！共新增/補齊 ${generatedTotal} 盞燈位。`,
            generatedTotal
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { }); // 忽略 rollback 可能發生的錯誤
        console.error('批次產生燈位失敗：', err);
        res.status(500).json({ success: false, message: `建立失敗：${err.message}` });
    } finally {
        client.release();
    }
});

app.get('/api/lanterns', async (req, res) => {
    const client = await pool.connect();
    try {
        const year = Number(req.query.year) || new Date().getFullYear();
        const existRes = await client.query('SELECT COUNT(*)::int AS cnt FROM lantern_seat WHERE lantern_year = $1', [year]);

        if (existRes.rows[0].cnt === 0) {
            await client.query('BEGIN');
            const configsRes = await client.query('SELECT * FROM lantern_config WHERE is_enabled = 1');
            const insertSeatSql = `
                INSERT INTO lantern_seat (seat_code, lantern_year, hall_name, seat_label, status, fee)
                VALUES ($1, $2, $3, $4, 'AVAILABLE', $5)
                ON CONFLICT (seat_code, lantern_year) DO NOTHING
            `;

            for (const cfg of configsRes.rows) {
                for (let i = 1; i <= cfg.total_capacity; i++) {
                    const num = i.toString().padStart(3, '0');
                    await client.query(insertSeatSql, [
                        `${cfg.type_code}-${num}`,
                        year,
                        cfg.hall_name,
                        `${cfg.type_name.slice(0, 2)}${num}`,
                        Number(cfg.default_fee)
                    ]);
                }
            }
            await client.query('COMMIT');
        }

        const seatsRes = await client.query(`
            SELECT seat_code, lantern_year, hall_name, seat_label, status, assigned_believer_name, phone, fee::float AS fee
            FROM lantern_seat
            WHERE lantern_year = $1
            ORDER BY seat_code ASC
        `, [year]);

        res.json({ success: true, year, data: seatsRes.rows });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

app.get('/api/lanterns/categories-summary', async (req, res) => {
    try {
        const year = Number(req.query.year) || new Date().getFullYear();
        const statsRes = await pool.query(`
            SELECT 
                c.type_code,
                c.type_name,
                c.hall_name,
                c.default_fee::float AS default_fee,
                c.total_capacity,
                c.is_enabled,
                COUNT(s.seat_code)::int AS actual_seats,
                COALESCE(SUM(CASE WHEN s.status = 'OCCUPIED' THEN 1 ELSE 0 END), 0)::int AS occupied_seats
            FROM lantern_config c
            LEFT JOIN lantern_seat s 
                ON s.seat_code LIKE c.type_code || '-%' AND s.lantern_year = $1
            WHERE c.is_enabled = 1
            GROUP BY c.type_code
            ORDER BY c.type_code ASC
        `, [year]);

        res.json({ success: true, year, data: statsRes.rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});



// =========================================================================
// 點燈開單與公庫日記帳寫入 (支援自訂金額修改)
// =========================================================================
app.post(['/api/lanterns/order', '/lanterns/order'], async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN'); // 開啟交易
        
        const {
            seatCodes,      // 點燈席位代碼陣列，如 ['T-001', 'G-002']
            believerName,   // 善信大名
            phone,          // 電話
            birthDate,      // 出生年月日
            birthTime,      // 出生時辰
            year,           // 點燈年度
            totalFee,       // 前端修改後的總金額！
            seatFees,        // 每盞座位的自訂金額對應表，如 { 'T-001': 500, 'G-002': 800 }
            handledBy
        } = req.body;

        console.error(`[點燈寫入準備] 席位: ${seatCodes}, 欲寫入金額: ${seatFees}`);

        if (!seatCodes || seatCodes.length === 0 || !believerName) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: '請提供完整的燈位與善信大名！' });
        }

        const orderYear = parseInt(year) || new Date().getFullYear();
        const recordNo = `REC-${year}-${Date.now().toString().slice(-4)}`; // 產生流水號收據
         

        // 1. 逐一更新每個燈位的狀態與「自訂緣金金額」
        for (const code of seatCodes) {
            // 優先取得前端該燈位的自訂金額，若無則採用 totalFee 平均或預設 600
            const customFee = (seatFees && seatFees[code] !== undefined)
                ? Number(seatFees[code])
                : (totalFee ? Math.round(Number(totalFee) / seatCodes.length) : 600);

            console.log(`[點燈寫入準備] 席位: ${code}, 欲寫入金額: ${totalFee}`);

            // 直接依 seat_code 更新，避免因年度欄位 null 或型態不合導致比對失敗
            const updateRes = await client.query(`
                    UPDATE lantern_seat
                    SET 
                        status = 'OCCUPIED',
                        assigned_believer_name = $1,
                        phone = $2,
                        birth_date = $3,
                        birth_time = $4,
                        fee = $5,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE seat_code = $6
                `, [believerName, phone || '', birthDate || null, birthTime || '吉時', totalFee, code]);

                        console.log(`[席位更新結果] 席位: ${code}, 影響筆數(rowCount): ${updateRes.rowCount}`);
                        if (updateRes.rowCount === 0) {
                            console.warn(`⚠️ 警告：資料庫找不到席位代碼為 ${code} 的資料！`);
                        }
             
        }

        // 2. 寫入公庫收支日記帳 (finance_records)
        // 計算總結算金額
        const totalAmount = Number(totalFee) || seatCodes.length * 600;
        
        const today = new Date().toISOString().split('T')[0];
        const codesArray = Array.isArray(seatCodes)
                ? seatCodes
                : (seatCodes ? String(seatCodes).split(',').map(s => s.trim()).filter(Boolean) : []);

        const memo = `辦理 ${year} 年度點燈安奉共 ${codesArray.length} 盞，燈位: ${codesArray.join(', ')}`;
       
        await client.query(`
            INSERT INTO finance_ledger (record_no, entry_date, entry_type, category, amount, party_name, phone, title, memo)
            VALUES ($1, $2, 'INCOME', '光明太歲燈緣金', $3, $4, $5, $6, $7)
        `, [
            recordNo,
            today,
            totalAmount,
            believerName,
            phone || '',
            memo,
            memo
        ]);

        //await client.query('COMMIT');
        //res.json({ success: true, message: '安奉登記成功', recordNo });

         

        const insertFinanceSql = `
            INSERT INTO finance_records (
                tx_no,
                tx_type,
                category,
                amount,
                payment_method,
                source_module,
                source_ref_id,
                payer_name,
                receipt_no,
                handled_by,
                memo,
                tx_date,
                created_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CURRENT_DATE, CURRENT_TIMESTAMP) 
        `;

         
        await client.query(insertFinanceSql, [
            recordNo,
            'INCOME', 
            '光明太歲燈緣金',
            totalAmount, // 關鍵：將前端修改後的總金額寫入財務帳
            'CASH',
            'LANTERN',
            year,
            believerName,
            recordNo,
            handledBy,
            memo
            
        ]);

        await client.query('COMMIT'); // 交易提交成功

        console.log(`[點燈成功] 善信: ${believerName}, 收據號: ${recordNo}, 總額: NT$ ${totalAmount}`);
        return res.json({
            success: true,
            recordNo: recordNo,
            message: '點燈安奉成功，金額已更新並寫入資料庫！'
        });
        
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[點燈開單失敗]:', err);
        return res.status(500).json({ success: false, message: '資料庫寫入失敗: ' + err.message });
    } finally {
        client.release();
    }
});

// --- [B] 廟宇人員與執事角色維護 ---
app.get('/api/settings/staff', async (req, res) => {
    try {
        const { rows } = await pool.query('SELECT * FROM temple_staff ORDER BY created_at ASC');
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/settings/staff', async (req, res) => {
    try {
        const { name, department, title, phone, memo } = req.body;
        if (!name || !department || !title) {
            return res.status(400).json({ success: false, message: '請填寫人員大名、組別與職稱' });
        }

        const staffId = `STF-${Date.now().toString().slice(-4)}`;
        await pool.query(`
            INSERT INTO temple_staff (staff_id, name, department, title, phone, memo)
            VALUES ($1, $2, $3, $4, $5, $6)
        `, [staffId, name, department, title, phone || '', memo || '']);

        res.json({ success: true, message: '廟務人員新增成功', staffId });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.delete('/api/settings/staff/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM temple_staff WHERE staff_id = $1', [req.params.id]);
        res.json({ success: true, message: '人員資料已移除' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- [C] 系統帳號與權限角色表維護 (sys_user) ---
app.get('/api/settings/users', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT user_id, username, real_name, role, status, created_at 
            FROM sys_user 
            ORDER BY created_at ASC
        `);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/settings/users', async (req, res) => {
    try {
        const { username, password, realName, role } = req.body;
        if (!username || !password || !realName || !role) {
            return res.status(400).json({ success: false, message: '帳號、密碼、姓名與身分權限為必填' });
        }

        const userId = `U${Date.now().toString().slice(-4)}`;
        await pool.query(`
            INSERT INTO sys_user (user_id, username, password, real_name, role, status)
            VALUES ($1, $2, $3, $4, $5, 'ACTIVE')
        `, [userId, username.trim(), password, realName.trim(), role]);

        res.json({ success: true, message: '系統使用者帳號建立成功' });
    } catch (err) {
        // PostgreSQL 的唯一鍵衝突 (Unique Violation) 錯誤代碼是 23505
        if (err.code === '23505' || err.message.toLowerCase().includes('unique')) {
            return res.status(400).json({ success: false, message: '此使用者帳號已被使用，請更換' });
        }
        res.status(500).json({ success: false, message: err.message });
    }
});

// 1. 個人自行變更密碼專用 API (驗證原密碼後更新)
app.patch('/api/settings/users/me/password', async (req, res) => {
    try {
        const { userId, username, oldPassword, newPassword } = req.body;

        if (!oldPassword || !newPassword) {
            return res.status(400).json({ success: false, message: '請填寫原密碼與新密碼' });
        }
        if (String(newPassword).trim().length < 4) {
            return res.status(400).json({ success: false, message: '新密碼長度至少需 4 個字元' });
        }
        if (oldPassword === newPassword) {
            return res.status(400).json({ success: false, message: '新密碼不可與原密碼相同' });
        }

        // 依 userId 或 username 查詢使用者現有密碼與狀態
        let userResult;
        if (userId) {
            userResult = await pool.query(
                'SELECT user_id, username, password, status FROM sys_user WHERE user_id = $1',
                [userId]
            );
        } else if (username) {
            userResult = await pool.query(
                'SELECT user_id, username, password, status FROM sys_user WHERE username = $1',
                [username]
            );
        } else {
            return res.status(400).json({ success: false, message: '缺少使用者識別資訊' });
        }

        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: '找不到該使用者帳號' });
        }

        const targetUser = userResult.rows[0];

        if (targetUser.status !== 'ACTIVE') {
            return res.status(403).json({ success: false, message: '此帳號已停用，無法變更密碼' });
        }

        // 核對原密碼
        if (targetUser.password !== oldPassword) {
            return res.status(401).json({ success: false, message: '目前原密碼輸入錯誤，請重新確認' });
        }

        // 寫入新密碼
        await pool.query(
            'UPDATE sys_user SET password = $1 WHERE user_id = $2',
            [String(newPassword).trim(), targetUser.user_id]
        );

        res.json({ success: true, message: '個人密碼變更成功' });
    } catch (err) {
        console.error('變更個人密碼錯誤:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 變更帳號狀態 (啟用/停用) 或 重設密碼
app.patch('/api/settings/users/:userId', async (req, res) => {
    try {
        const { status, password, role } = req.body;
        const { userId } = req.params;

        if (status) {
            await pool.query('UPDATE sys_user SET status = $1 WHERE user_id = $2', [status, userId]);
        }
        if (password) {
            await pool.query('UPDATE sys_user SET password = $1 WHERE user_id = $2', [password, userId]);
        }
        if (role) {
            await pool.query('UPDATE sys_user SET role = $1 WHERE user_id = $2', [role, userId]);
        }

        res.json({ success: true, message: '帳號資訊已成功更新' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 2. 廟宇沿革 API 路由
// =========================================================================

// 取得沿革總體資訊 (包含基本文案與時光軸)
app.get('/api/history', async (req, res) => {
    try {
        // 取得主文案 (沒有資料時給空物件)
        const mainRes = await pool.query('SELECT * FROM temple_history WHERE id = $1', ['MAIN']);
        const main = mainRes.rows[0] || {};

        // 取得時光軸列表
        const timelineRes = await pool.query('SELECT * FROM temple_timeline ORDER BY sort_order ASC, solar_year ASC');

        res.json({ success: true, data: { ...main, timeline: timelineRes.rows } });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 維護沿革主內文 (後台)
app.post('/api/history/main', async (req, res) => {
    try {
        const { title, subtitle, summaryHtml, deitiesHtml } = req.body;

        // PostgreSQL 的 UPSERT 語法 (ON CONFLICT DO UPDATE)
        await pool.query(`
            INSERT INTO temple_history (id, title, subtitle, summary_html, deities_html, updated_at)
            VALUES ('MAIN', $1, $2, $3, $4, CURRENT_TIMESTAMP)
            ON CONFLICT (id) DO UPDATE SET
                title = EXCLUDED.title,
                subtitle = EXCLUDED.subtitle,
                summary_html = EXCLUDED.summary_html,
                deities_html = EXCLUDED.deities_html,
                updated_at = CURRENT_TIMESTAMP
        `, [title, subtitle, summaryHtml, deitiesHtml]);

        res.json({ success: true, message: '廟宇沿革主文更新成功！' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 新增/修改大事記里程碑
app.post('/api/history/timeline', async (req, res) => {
    try {
        const { id, dynastyEra, solarYear, eventTitle, eventContent, iconTag, sortOrder } = req.body;

        if (!eventTitle || !solarYear) {
            return res.status(400).json({ success: false, message: '請填寫年份與事蹟標題' });
        }

        if (id) {
            // 有帶 ID 表示更新
            await pool.query(`
                UPDATE temple_timeline 
                SET dynasty_era = $1, solar_year = $2, event_title = $3, event_content = $4, icon_tag = $5, sort_order = $6
                WHERE id = $7
            `, [dynastyEra || '', solarYear, eventTitle, eventContent || '', iconTag || '🏛️', Number(sortOrder) || 0, id]);
        } else {
            // 無 ID 表示新增
            await pool.query(`
                INSERT INTO temple_timeline (dynasty_era, solar_year, event_title, event_content, icon_tag, sort_order)
                VALUES ($1, $2, $3, $4, $5, $6)
            `, [dynastyEra || '', solarYear, eventTitle, eventContent || '', iconTag || '🏛️', Number(sortOrder) || 0]);
        }

        res.json({ success: true, message: '歷史大事記儲存成功！' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 刪除大事記
app.delete('/api/history/timeline/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM temple_timeline WHERE id = $1', [req.params.id]);
        res.json({ success: true, message: '里程碑已刪除' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// =========================================================================
// 6. 財務日記帳與傳票 API
// =========================================================================

app.post('/api/finance/income', async (req, res) => {
    try {
        const { payerName, category, amount, paymentMethod, memo, handledBy, txDate } = req.body;
        if (!payerName || !amount || Number(amount) <= 0) {
            return res.status(400).json({ success: false, message: '請填寫信眾姓名與正確的功德金額！' });
        }

        const timestamp = Date.now().toString();
        const txNo = `TX-${timestamp.slice(-8)}`;
        const receiptNo = `REC-${timestamp.slice(-6)}`;
        const finalDate = txDate || new Date().toISOString().slice(0, 10);

        const result = await pool.query(`
            INSERT INTO finance_records (
                tx_no, tx_type, category, amount, payment_method,
                source_module, payer_name, receipt_no, handled_by, memo, tx_date, created_at
            ) VALUES (
                $1, 'INCOME', $2, $3, $4, 'MANUAL', $5, $6, $7, $8, $9, CURRENT_TIMESTAMP
            )
            RETURNING id
        `, [txNo, category || '隨喜油香功德金', Number(amount), paymentMethod || 'CASH', payerName, receiptNo, handledBy || '會計組', memo || '', finalDate]);

        res.json({
            success: true,
            message: `功德款開立成功！收據字軌：${receiptNo}`,
            data: { id: result.rows[0].id, txNo, receiptNo }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: '資料庫寫入異常: ' + err.message });
    }
});

app.post('/api/finance/expense', async (req, res) => {
    try {
        const { payeeName, category, amount, paymentMethod, memo, txDate, handledBy } = req.body;
        if (!payeeName || !amount || Number(amount) <= 0) {
            return res.status(400).json({ success: false, message: '請完整填寫受款廠商/經手人，以及大於 0 的支出金額！' });
        }

        const timestamp = Date.now().toString();
        const txNo = `EXP-${timestamp.slice(-8)}`;
        const finalDate = txDate || new Date().toISOString().slice(0, 10);

        const result = await pool.query(`
            INSERT INTO finance_records (
                tx_no, tx_type, category, amount, payment_method,
                source_module, payer_name, handled_by, memo, tx_date, created_at
            ) VALUES (
                $1, 'EXPENSE', $2, $3, $4, 'MANUAL', $5, $6, $7, $8, CURRENT_TIMESTAMP
            )
            RETURNING id
        `, [txNo, category || '常態公務支出', Number(amount), paymentMethod || 'CASH', payeeName.trim(), handledBy || '會計組', memo ? memo.trim() : '', finalDate]);

        res.json({
            success: true,
            message: `廟務支出登錄成功！傳票編號：${txNo}`,
            data: { id: result.rows[0].id, txNo }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: '資料庫寫入支出失敗: ' + err.message });
    }
});

app.get('/api/finance/records', async (req, res) => {
    try {
        const { txType, category, startDate, endDate } = req.query;

        let conditions = ["1=1"];
        let params = [];
        let paramIdx = 1;

        if (txType && txType !== 'ALL') {
            conditions.push(`tx_type = $${paramIdx++}`);
            params.push(txType);
        }

        if (category && category !== 'ALL') {
            conditions.push(`category = $${paramIdx++}`);
            params.push(category);
        }

        if (startDate) {
            conditions.push(`tx_date >= $${paramIdx++}`);
            params.push(startDate);
        }
        if (endDate) {
            conditions.push(`tx_date <= $${paramIdx++}`);
            params.push(endDate);
        }

        const whereSql = conditions.join(" AND ");

        const sql = `
            SELECT 
                id,
                COALESCE(tx_no, '') AS "txNo",
                COALESCE(tx_type, 'INCOME') AS "txType",
                COALESCE(category, '未分類') AS category,
                COALESCE(amount, 0)::float AS amount,
                COALESCE(payment_method, 'CASH') AS "paymentMethod",
                COALESCE(source_module, 'MANUAL') AS "sourceModule",
                COALESCE(payer_name, '無名氏') AS "payerName",
                COALESCE(receipt_no, '') AS "receiptNo",
                COALESCE(handled_by, '會計組') AS "handledBy",
                COALESCE(memo, '') AS memo,
                TO_CHAR(COALESCE(tx_date, CURRENT_DATE), 'YYYY-MM-DD') AS "txDate",
                created_at AS "createdAt"
            FROM finance_records
            WHERE ${whereSql}
            ORDER BY tx_date DESC, id DESC
        `;

        const recordsRes = await pool.query(sql, params);

        const summarySql = `
            SELECT 
                COALESCE(SUM(CASE WHEN tx_type = 'INCOME' THEN amount ELSE 0 END), 0)::float AS "totalIncome",
                COALESCE(SUM(CASE WHEN tx_type = 'EXPENSE' THEN amount ELSE 0 END), 0)::float AS "totalExpense"
            FROM finance_records
            WHERE ${whereSql}
        `;

        const summaryRes = await pool.query(summarySql, params);
        const summaryRow = summaryRes.rows[0] || {};
        const totalIncome = Number(summaryRow.totalIncome) || 0;
        const totalExpense = Number(summaryRow.totalExpense) || 0;

        res.json({
            success: true,
            data: recordsRes.rows,
            summary: {
                totalIncome,
                totalExpense,
                balance: totalIncome - totalExpense
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: '讀取財務資料庫失敗: ' + err.message });
    }
});

// =========================================================================
// 法會收費核銷 API：同步寫入 finance_records
// =========================================================================
app.patch('/api/events/roster/:regId/verify-pay', async (req, res) => {
    const { regId } = req.params;
    const { role, verifiedBy } = req.body;

    // 嚴格權限防護：僅限會計出納與系統管理員
    if (!['ACCOUNTANT', 'ADMIN'].includes(role)) {
        return res.status(403).json({ success: false, message: '權限不足！收費核銷僅限會計組或管理員操作。' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. 查詢該筆報名紀錄並行鎖（FOR UPDATE），確認為 PENDING 狀態並取得金額與活動資訊
        const rosterSql = `
            SELECT 
                r.reg_id,
                r.event_id,
                r.name AS applicant_name,
                r.phone,
                r.category,
                r.seats,
                r.amount::float AS amount,
                r.pay_status,
                e.name AS event_name
            FROM event_roster r
            JOIN temple_events e ON r.event_id = e.id
            WHERE r.reg_id = $1
            FOR UPDATE OF r
        `;
        const rosterRes = await client.query(rosterSql, [regId]);

        if (rosterRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: '查無該筆法會登記紀錄！' });
        }

        const record = rosterRes.rows[0];
        if (record.pay_status === 'PAID') {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: '此筆登記已完成收費核銷，請勿重複開單！' });
        }
        if (record.pay_status === 'CANCELLED') {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: '此筆登記已取消，無法進行收費！' });
        }

        // 2. 產生收據編號與傳票號碼
        const timestamp = Date.now().toString();
        const receiptNo = `REC-${timestamp.slice(-6)}`;
        const txNo = `TX-EVT-${timestamp.slice(-8)}`;
        const today = new Date().toISOString().slice(0, 10);
        const verifier = verifiedBy || '會計組';

        // 3. 更新 event_roster 狀態為 PAID
        await client.query(`
            UPDATE event_roster
            SET pay_status = 'PAID',
                receipt_no = $1,
                verified_by = $2,
                verified_at = CURRENT_TIMESTAMP
            WHERE reg_id = $3
        `, [receiptNo, verifier, regId]);

        // 4. 【核心整合】自動同步寫入 finance_records (功德收入)
        const memoStr = `法會護持功德款：${record.event_name}（${record.category || '闔家祈安'} 共 ${record.seats} 席）`;

        await client.query(`
            INSERT INTO public.finance_records (
                tx_no,
                tx_type,
                category,
                amount,
                payment_method,
                source_module,
                source_ref_id,
                payer_name,
                receipt_no,
                handled_by,
                memo,
                tx_date,
                created_at
            ) VALUES (
                $1,
                'INCOME',
                '法會科儀功德金',
                $2,
                'CASH',
                'EVENT',
                $3,
                $4,
                $5,
                $6,
                $7,
                $8::date,
                CURRENT_TIMESTAMP
            )
        `, [
            txNo,
            record.amount,
            regId,
            record.applicant_name,
            receiptNo,
            verifier,
            memoStr,
            today
        ]);

        await client.query('COMMIT');

        console.log(`[法會核銷成功] 登記號: ${regId} | 金額: NT$ ${record.amount} | 收據: ${receiptNo} | 傳票: ${txNo}`);

        res.json({
            success: true,
            message: `收費核定成功！已同步登入公庫財務日記帳，開立收據：${receiptNo}`,
            data: {
                regId,
                receiptNo,
                txNo,
                amount: record.amount
            }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[法會核銷失敗]:', err);
        res.status(500).json({ success: false, message: '核銷失敗，資料庫寫入異常: ' + err.message });
    } finally {
        client.release();
    }
});
// =========================================================================
// 7. 線上諮詢與回覆管理 API (guest_inquiries)
// =========================================================================

app.post('/api/inquiries', async (req, res) => {
    try {
        const { name, phone, email, category, message } = req.body;
        if (!name || !phone || !message) {
            return res.status(400).json({ success: false, message: '請完整填寫必填欄位' });
        }

        await pool.query(`
            INSERT INTO guest_inquiries (name, phone, email, category, message)
            VALUES ($1, $2, $3, $4, $5)
        `, [name, phone, email || '', category || '一般諮詢', message]);

        res.json({ success: true, message: '諮詢表單已成功送出' });
    } catch (err) {
        res.status(500).json({ success: false, message: '伺服器處理失敗' });
    }
});

app.get('/api/inquiries', async (req, res) => {
    try {
        const { status, keyword } = req.query;
        let conditions = ["1=1"];
        let params = [];
        let paramIdx = 1;

        if (status && status !== 'ALL') {
            conditions.push(`status = $${paramIdx++}`);
            params.push(status);
        }

        if (keyword && keyword.trim()) {
            conditions.push(`(name ILIKE $${paramIdx} OR phone ILIKE $${paramIdx} OR message ILIKE $${paramIdx})`);
            params.push(`%${keyword.trim()}%`);
            paramIdx++;
        }

        const sql = `
            SELECT 
                id, name, phone, COALESCE(email, '') AS email,
                category, message, status, COALESCE(reply_note, '') AS reply_note,
                created_at
            FROM guest_inquiries
            WHERE ${conditions.join(" AND ")}
            ORDER BY CASE WHEN status = 'PENDING' THEN 0 ELSE 1 END, created_at DESC
        `;

        const { rows } = await pool.query(sql, params);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: '伺服器讀取異常' });
    }
});

app.patch('/api/inquiries/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { status, replyNote } = req.body;

        const result = await pool.query(`
            UPDATE guest_inquiries
            SET status = COALESCE($1, status),
                reply_note = COALESCE($2, reply_note)
            WHERE id = $3
        `, [status || null, replyNote !== undefined ? replyNote : null, id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, message: '查無該筆諮詢紀錄' });
        }

        res.json({ success: true, message: '諮詢紀錄已成功更新！' });
    } catch (err) {
        res.status(500).json({ success: false, message: '伺服器更新失敗' });
    }
});

app.get('/api/inquiries/my', async (req, res) => {
    try {
        const phone = (req.query.phone || '').trim();
        if (!phone) {
            return res.status(400).json({ success: false, message: '請提供聯絡電話以供查詢' });
        }

        const sql = `
            SELECT 
                id, name, category, message, status,
                COALESCE(reply_note, '') AS reply_note,
                created_at
            FROM guest_inquiries
            WHERE phone = $1
            ORDER BY created_at DESC
        `;

        const { rows } = await pool.query(sql, [phone]);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: '伺服器讀取留言失敗: ' + err.message });
    }
});

// =========================================================================
// 8. 系統設定與歷史沿革等其他 API
// =========================================================================

app.get('/api/settings/contact', async (req, res) => {
    try {
        const { rows } = await pool.query('SELECT setting_value FROM system_settings WHERE setting_key = $1', ['contact_info']);
        const row = rows[0];
        if (!row || !row.setting_value) return res.json({ success: true, data: null });
        const parsedData = typeof row.setting_value === 'string' ? JSON.parse(row.setting_value) : row.setting_value;
        res.json({ success: true, data: parsedData });
    } catch (err) {
        res.status(500).json({ success: false, message: '資料庫讀取異常' });
    }
});

app.post('/api/settings/contact', async (req, res) => {
    try {
        const jsonString = JSON.stringify(req.body);
        await pool.query(`
            INSERT INTO system_settings (setting_key, setting_value, category, description, updated_at)
            VALUES ($1, $2::jsonb, 'CONTACT', '廟宇公開聯絡資訊與參香指引', CURRENT_TIMESTAMP)
            ON CONFLICT (setting_key) DO UPDATE SET
                setting_value = EXCLUDED.setting_value,
                updated_at = CURRENT_TIMESTAMP
        `, ['contact_info', jsonString]);
        res.json({ success: true, message: '廟宇聯絡資訊已成功寫入 PostgreSQL！' });
    } catch (err) {
        res.status(500).json({ success: false, message: '資料庫儲存失敗' });
    }
});

app.post('/api/auth/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) return res.status(400).json({ success: false, message: '請輸入帳號與密碼' });

        const userRes = await pool.query('SELECT * FROM sys_user WHERE username = $1', [username]);
        const user = userRes.rows[0];

        if (!user || user.password !== password) return res.status(401).json({ success: false, message: '帳號或密碼錯誤' });
        if (user.status !== 'ACTIVE') return res.status(403).json({ success: false, message: '帳號已停用' });

        const token = `TPL-TOKEN-${user.user_id}-${Date.now()}`;
        res.json({
            success: true,
            message: '登入成功',
            token,
            user: {
                userId: user.user_id,
                username: user.username,
                realName: user.real_name,
                real_name: user.real_name,
                role: user.role
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// 神尊法相照片上傳目錄與 API
// =========================================================================
const uploadDeityDir = path.join(__dirname, 'public', 'images', 'Deities');
if (!fs.existsSync(uploadDeityDir)) {
    fs.mkdirSync(uploadDeityDir, { recursive: true });
    console.log(`[系統提示] 已建立神尊法相目錄：${uploadDeityDir}`);
}

// 2. 神尊專屬相片上傳
app.post('/api/upload/deity-photo', (req, res) => {
    try {
        const { fileBase64 } = req.body;
        if (!fileBase64) {
            return res.status(400).json({ success: false, message: '未接收到相片內容' });
        }

        console.log(`[神尊相片] 成功接收，已轉為資料庫長字串格式。`);

        // 直接將 Base64 字串當作圖片 URL 丟回給前端存入 DB
        res.json({
            success: true,
            message: '相片檔案已成功轉換，請點擊「儲存」寫入資料庫',
            fileUrl: fileBase64
        });
    } catch (err) {
        console.error('[神尊相片上傳錯誤]:', err.message);
        res.status(500).json({ success: false, message: '處理失敗: ' + err.message });
    }
});


// =========================================================================
// 五公祖師聖尊聖紀與法相相簿 API (對應 settings.html & history.html)
// =========================================================================

// 1. 取得五公聖紀與相簿資料清冊 (公開端點)
app.get('/api/settings/deities', async (req, res) => {
    try {
        const { rows } = await pool.query(
            "SELECT setting_value FROM system_settings WHERE setting_key = $1",
            ['deities_info']
        );
        const row = rows[0];

        if (row && row.setting_value) {
            const data = typeof row.setting_value === 'string'
                ? JSON.parse(row.setting_value)
                : row.setting_value;
            return res.json({ success: true, data });
        }

        // 若資料庫尚未建檔，回傳五位祖師的初始預設資料結構
        const defaultDeities = [
            {
                id: 'zhi_gong',
                name: '寶誌禪師（誌公祖師）',
                alias: '誌公大師',
                summary: '南朝梁代高僧，主慈悲救度與息災解厄',
                bio: '誌公禪師梁武帝尊為國師，編撰《梁皇寶懺》救度眾生。',
                photos: [{ url: 'images/deities/zhi_gong_1.jpg', caption: '正殿誌公祖師金身' }]
            },
            {
                id: 'lang_gong',
                name: '朗公菩薩',
                alias: '朗公聖尊',
                summary: '德高望重，清修苦行，化導一方',
                bio: '行持苦修，具無礙辯才，化度四方黎民。',
                photos: [{ url: 'images/deities/lang_gong_1.jpg', caption: '朗公菩薩法相' }]
            },
            {
                id: 'kang_gong',
                name: '康公菩薩',
                alias: '康公尊尊',
                summary: '身心清泰，主佑信眾體健安康',
                bio: '以無緣大慈普度眾生，佑護信眾身心康泰。',
                photos: [{ url: 'images/deities/kang_gong_1.jpg', caption: '康公菩薩慈悲金身' }]
            },
            {
                id: 'bao_gong',
                name: '寶公菩薩',
                alias: '寶公祖師',
                summary: '智光如寶，庇護善信百業興旺',
                bio: '代表佛慧珍寶，開示行善積德乃福報之根基。',
                photos: [{ url: 'images/deities/bao_gong_1.jpg', caption: '寶公菩薩莊嚴寶相' }]
            },
            {
                id: 'hua_gong',
                name: '化公菩薩',
                alias: '化公仙師',
                summary: '應化無方，解冤釋結平息人間爭端',
                bio: '千百億化身普施教化，逢凶化吉。',
                photos: [{ url: 'images/deities/hua_gong_1.jpg', caption: '化公菩薩神尊特寫' }]
            }
        ];

        res.json({ success: true, data: defaultDeities });
    } catch (err) {
        console.error('讀取神明聖紀失敗:', err.message);
        res.status(500).json({ success: false, message: '資料庫讀取異常: ' + err.message });
    }
});

// 2. 儲存五公聖紀與相簿資料 (限 ADMIN 權限存取)
app.post('/api/settings/deities', async (req, res) => {
    try {
        const deitiesData = req.body;
        if (!deitiesData || !Array.isArray(deitiesData)) {
            return res.status(400).json({ success: false, message: '請求資料格式錯誤，必須為神尊陣列！' });
        }

        const jsonString = JSON.stringify(deitiesData);

        // 使用 ON CONFLICT (setting_key) 自動更新或插入
        await pool.query(`
            INSERT INTO system_settings (setting_key, setting_value, category, description, updated_at)
            VALUES ('deities_info', $1::jsonb, 'HISTORY', '五公祖師聖紀與照片資料庫', CURRENT_TIMESTAMP)
            ON CONFLICT (setting_key) DO UPDATE SET
                setting_value = EXCLUDED.setting_value,
                category = EXCLUDED.category,
                description = EXCLUDED.description,
                updated_at = CURRENT_TIMESTAMP
        `, [jsonString]);

        res.json({ success: true, message: '五尊神明聖紀與相片資料已成功儲存至 PostgreSQL！' });
    } catch (err) {
        console.error('儲存神明聖紀失敗:', err.message);
        res.status(500).json({ success: false, message: '資料庫寫入失敗: ' + err.message });
    }
});
// =========================================================================
// 信眾快速查詢 API (對應 believer_member 與 family_household) - PostgreSQL 版
// =========================================================================
app.get('/api/believers/search', async (req, res) => {
    try {
        const keyword = (req.query.q || '').trim();
        console.log('[信眾查詢 API] 收到關鍵字:', keyword);

        if (!keyword) {
            return res.json({ success: true, data: [] });
        }

        const param = `%${keyword}%`;

        // 1. Postgres 使用 $1 作為參數，且支援 ILIKE (不區分大小寫的 LIKE)
        // 2. camelCase 別名必須加上雙引號，例如 AS "familyCode"
        const sql = `
            SELECT 
                bm.member_id AS id,
                bm.name,
                COALESCE(bm.phone, '') AS phone,
                bm.relationship,
                bm.zodiac,
                bm.family_code AS "familyCode",
                COALESCE(fh.address, '') AS address
            FROM believer_member bm
            LEFT JOIN family_household fh ON bm.family_code = fh.family_code
            WHERE bm.name ILIKE $1 
               OR bm.phone ILIKE $1 
               OR bm.id_number ILIKE $1
            ORDER BY bm.created_at DESC
            LIMIT 10
        `;

        // 假設 db 是從 'pg' 套件建立的 pool (例如 const db = new Pool(...))
        // 必須使用 await 來等待非同步查詢結果
        const result = await pool.query(sql, [param]);
        const believers = result.rows; // Postgres 的查詢結果資料會放在 .rows 裡面

        console.log(`[信眾查詢 API] 查詢成功，共回傳 ${believers.length} 筆`);

        res.json({
            success: true,
            data: believers
        });

    } catch (err) {
        console.error('❌ [信眾查詢 SQL Error]:', err.message);
        res.status(500).json({
            success: false,
            message: '資料庫查詢失敗: ' + err.message
        });
    }
});

// =========================================================================
// 1. 中繼軟體調整：確保支援 Base64 大容量傳輸 (請置於路由前)
// =========================================================================
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// =========================================================================
// 1. 智慧善語錄 API：查詢清單 (GET /api/settings/quotes)
// =========================================================================
app.get(['/api/settings/quotes', '/settings/quotes'], async (req, res) => {
    try {
        const queryText = `
            SELECT id, title, author, tag, image_url AS "imageUrl", content, date 
            FROM quotes 
            ORDER BY date DESC, id DESC
        `;
        // 使用 pool.query
        const result = await pool.query(queryText);

        return res.json({
            success: true,
            data: result.rows
        });
    } catch (err) {
        console.error('[API 讀取善語錄失敗]:', err);
        return res.status(500).json({
            success: false,
            message: '讀取善語錄資料失敗：' + err.message
        });
    }
});

// =========================================================================
// 2. 智慧善語錄 API：全量覆蓋儲存 (POST /api/settings/quotes)
// =========================================================================
app.post(['/api/settings/quotes', '/settings/quotes'], async (req, res) => {
    const quotesList = req.body;

    if (!Array.isArray(quotesList)) {
        return res.status(400).json({
            success: false,
            message: '格式錯誤，傳入主體必須為陣列清單！'
        });
    }

    // 從 pool 連線池取得 client 執行事務
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // 1. 清空舊清單
        await client.query('DELETE FROM quotes');

        // 2. 逐筆寫入新資料 (支援 Base64)
        const insertText = `
            INSERT INTO quotes (id, title, author, tag, image_url, content, date)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        `;

        for (const item of quotesList) {
            await client.query(insertText, [
                item.id || Date.now(),
                item.title || '',
                item.author || '五公祖師法音',
                item.tag || '福慧兼修',
                item.imageUrl || '',
                item.content || '',
                item.date || new Date().toISOString().slice(0, 10)
            ]);
        }

        await client.query('COMMIT');

        console.log(`[善語錄更新成功] 共儲存 ${quotesList.length} 筆資料`);
        return res.json({
            success: true,
            message: '善語錄清單已成功儲存！'
        });

    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[API 儲存善語錄失敗]:', err);
        return res.status(500).json({
            success: false,
            message: '儲存善語錄失敗：' + err.message
        });
    } finally {
        // 歸還連線至連線池
        client.release();
    }
});

// =========================================================================
// 活動歷程 API (GET /api/activities & POST /api/activities)
// =========================================================================
app.get(['/api/activities', '/activities'], async (req, res) => {
    try {
        const queryText = `SELECT * FROM activities ORDER BY activity_date DESC, id DESC`;
        const result = await pool.query(queryText);
        return res.json({ success: true, data: result.rows });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post(['/api/activities', '/activities'], async (req, res) => {
    try {
        const { id, title, category, activityDate, lunarDate, coordinator, description, schedule, photos } = req.body;
        const actId = id || Date.now();

        const queryText = `
            INSERT INTO activities (id, title, category, activity_date, lunar_date, coordinator, description, schedule_json, photos_json)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (id) DO UPDATE SET
                title = EXCLUDED.title,
                category = EXCLUDED.category,
                activity_date = EXCLUDED.activity_date,
                lunar_date = EXCLUDED.lunar_date,
                coordinator = EXCLUDED.coordinator,
                description = EXCLUDED.description,
                schedule_json = EXCLUDED.schedule_json,
                photos_json = EXCLUDED.photos_json
        `;
        await pool.query(queryText, [
            actId, title, category, activityDate, lunarDate, coordinator, description,
            JSON.stringify(schedule || []), JSON.stringify(photos || [])
        ]);

        return res.json({ success: true, message: '活動歷程已成功儲存' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});
 
// =========================================================================
// Facebook 嵌入參數儲存 (POST /api/settings/fb-configs)
// =========================================================================
app.post(['/api/settings/fb-configs', '/settings/fb-configs'], async (req, res) => {
    try {
        const {
            key,
            embedType,
            title,
            pageUrl,
            allowFullScreen,
            autoplay,
            showText,
            tabTimeline,
            tabEvents,
            tabMessages,
            width,
            height,
            adaptContainerWidth,
            smallHeader,
            hideCover,
            showFacepile
        } = req.body;

        if (!key || !title || !pageUrl) {
            return res.status(400).json({ success: false, message: '請填寫完整代碼 Key、名稱與網址！' });
        }

        const queryText = `
            INSERT INTO fb_embed_configs (
                key, embed_type, title, page_url, 
                allow_fullscreen, autoplay, show_text,
                tab_timeline, tab_events, tab_messages,
                width, height, adapt_container_width, 
                small_header, hide_cover, show_facepile, 
                updated_at
            )
            VALUES (
                $1, $2, $3, $4, 
                $5, $6, $7, 
                $8, $9, $10, 
                $11, $12, $13, 
                $14, $15, $16, 
                CURRENT_TIMESTAMP
            )
            ON CONFLICT (key) DO UPDATE SET
                embed_type = EXCLUDED.embed_type,
                title = EXCLUDED.title,
                page_url = EXCLUDED.page_url,
                allow_fullscreen = EXCLUDED.allow_fullscreen,
                autoplay = EXCLUDED.autoplay,
                show_text = EXCLUDED.show_text,
                tab_timeline = EXCLUDED.tab_timeline,
                tab_events = EXCLUDED.tab_events,
                tab_messages = EXCLUDED.tab_messages,
                width = EXCLUDED.width,
                height = EXCLUDED.height,
                adapt_container_width = EXCLUDED.adapt_container_width,
                small_header = EXCLUDED.small_header,
                hide_cover = EXCLUDED.hide_cover,
                show_facepile = EXCLUDED.show_facepile,
                updated_at = CURRENT_TIMESTAMP
            RETURNING id;
        `;

        await pool.query(queryText, [
            key.trim(),
            embedType || 'PAGE',
            title.trim(),
            pageUrl.trim(),
            allowFullScreen ?? true,
            autoplay ?? false,
            showText ?? false,
            tabTimeline ?? true,
            tabEvents ?? false,
            tabMessages ?? false,
            parseInt(width) || 500,
            parseInt(height) || 400,
            adaptContainerWidth ?? true,
            smallHeader ?? false,
            hideCover ?? false,
            showFacepile ?? true
        ]);

        console.log(`[FB Config 儲存成功] Key: ${key}, Type: ${embedType || 'PAGE'}`);
        return res.json({
            success: true,
            message: 'Facebook 嵌入配置已成功寫入資料庫！'
        });
    } catch (err) {
        console.error('[API 儲存 FB 配置失敗]:', err);
        return res.status(500).json({
            success: false,
            message: '資料庫寫入失敗: ' + err.message
        });
    }
});

// 讀取所有配置 API (確保有讀出 embedType 等新欄位)
app.get(['/api/settings/fb-configs', '/settings/fb-configs'], async (req, res) => {
    try {
        const queryText = `
            SELECT 
                id,
                key,
                embed_type AS "embedType",
                title,
                page_url AS "pageUrl",
                allow_fullscreen AS "allowFullScreen",
                autoplay,
                show_text AS "showText",
                tab_timeline AS "tabTimeline",
                tab_events AS "tabEvents",
                tab_messages AS "tabMessages",
                width,
                height,
                adapt_container_width AS "adaptContainerWidth",
                small_header AS "smallHeader",
                hide_cover AS "hideCover",
                show_facepile AS "showFacepile",
                is_active AS "isActive",
                updated_at AS "updatedAt"
            FROM fb_embed_configs
            ORDER BY id ASC
        `;
        const result = await pool.query(queryText);
        return res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('[API 讀取 FB 配置失敗]:', err);
        return res.status(500).json({ success: false, message: '伺服器讀取失敗: ' + err.message });
    }
});

// =========================================================================
// 刪除 Facebook 嵌入配置 API (DELETE /api/settings/fb-configs/:key)
// =========================================================================

// =========================================================================
// Facebook 配置 刪除 API (同時支援 /api/settings/... 與 /settings/...)
// =========================================================================
app.delete(['/api/settings/fb-configs/:key', '/settings/fb-configs/:key'], async (req, res) => {
    try {
        console.log(`[DELETE 請求收到] 欲刪除 Key: "${req.params.key}"`);
        const key = decodeURIComponent(req.params.key).trim();
        console.log(`[DELETE 請求收到] 欲刪除 Key: "${key}"`);

        const result = await pool.query('DELETE FROM fb_embed_configs WHERE key = $1', [key]);

        if (result.rowCount === 0) {
            console.warn(`[刪除失敗] 資料庫查無 Key: "${key}"`);
            return res.status(404).json({
                success: false,
                message: `資料庫查無代碼為「${key}」的設定項目`
            });
        }

        console.log(`[刪除成功] 已移除 Key: "${key}"`);
        return res.json({
            success: true,
            message: `配置代碼「${key}」已成功自資料庫刪除！`
        });
    } catch (err) {
        console.error('[DELETE 執行異常]:', err);
        return res.status(500).json({
            success: false,
            message: '資料庫刪除失敗: ' + err.message
        });
    }
});

// 啟動伺服器
const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`=================================================`);
        console.log(`五公祖師巖伺服器啟動於：http://localhost:${PORT}`);
        console.log(`已連接 PostgreSQL 資料庫：${process.env.PGDATABASE || 'Temple'}`);
        console.log(`=================================================`);
    });
});
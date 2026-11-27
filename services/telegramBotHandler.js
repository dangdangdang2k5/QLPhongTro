const { pool } = require('../config/database');
const BillingService = require('./billingService');
const TelegramService = require('./telegramService');
const SchedulerService = require('./schedulerService');

function formatVnNow() {
    return new Intl.DateTimeFormat('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    }).format(new Date());
}

class TelegramBotHandler {
    static async handleUpdate(update) {
        if (!update) return;

        if (update.callback_query) {
            await this.handleCallbackQuery(update.callback_query);
            return;
        }

        const message = update.message || update.edited_message;
        if (message && message.chat && message.chat.id && message.text) {
            await this.handleCommand(message);
        }
    }

    /**
     * Xử lý nút bấm 1-chạm: [ ✅ Duyệt ĐÃ THU ] / [ ❌ Báo Sai Số Tiền ]
     */
    static async handleCallbackQuery(cq) {
        const chatId = cq.message?.chat?.id;
        const messageId = cq.message?.message_id;
        const data = cq.data || '';

        if (!TelegramService.isAdminChatId(chatId)) {
            await TelegramService.answerCallbackQuery(cq.id, '⛔ Bạn không có quyền thực hiện thao tác này!', true);
            return;
        }

        const approveMatch = /^approve_inv_(\d+)$/.exec(data);
        const rejectMatch = /^reject_inv_(\d+)$/.exec(data);

        if (!approveMatch && !rejectMatch) {
            await TelegramService.answerCallbackQuery(cq.id, 'Lệnh không hợp lệ.');
            return;
        }

        const invoiceId = parseInt((approveMatch || rejectMatch)[1], 10);
        const isApprove = Boolean(approveMatch);

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();

            const [rows] = await conn.query(
                `SELECT i.*, r.room_number
                 FROM invoices i
                 JOIN rooms r ON i.room_id = r.id
                 WHERE i.id = ? FOR UPDATE`,
                [invoiceId]
            );

            if (rows.length === 0) {
                await conn.rollback();
                await TelegramService.answerCallbackQuery(cq.id, 'Không tìm thấy hóa đơn này.', true);
                return;
            }

            const invoice = rows[0];
            const nowStr = formatVnNow();

            if (isApprove) {
                await conn.query('UPDATE invoices SET status = "PAID", updated_at = NOW() WHERE id = ?', [invoiceId]);
                await conn.query(
                    `UPDATE payments SET status = 'CONFIRMED', note = 'Admin duyệt 1-chạm qua Telegram', updated_at = NOW()
                     WHERE invoice_id = ? AND status = 'PENDING'`,
                    [invoiceId]
                );
                await conn.query(
                    'INSERT INTO audit_logs (user_id, action, details, ip_address) VALUES (NULL, ?, ?, ?)',
                    ['APPROVE_PAYMENT_TELEGRAM', JSON.stringify({ invoiceId, chatId }), 'telegram-bot']
                );
                await conn.commit();

                await TelegramService.answerCallbackQuery(cq.id, `✅ Đã duyệt ${invoice.room_number} thành ĐÃ THU!`);

                const updatedText =
                    `🔔 <b>THÔNG BÁO CHUYỂN KHOẢN (QLPhongTro PRO)</b>\n\n` +
                    `🏠 <b>Phòng:</b> ${invoice.room_number}\n` +
                    `💰 <b>Số tiền:</b> ${BillingService.formatCurrency(invoice.total_amount)}\n` +
                    `📅 <b>Kỳ:</b> Tháng ${invoice.payment_month}/${invoice.payment_year}\n\n` +
                    `✅ <b>ĐÃ DUYỆT ĐÃ THU lúc ${nowStr} qua Telegram!</b>`;

                await TelegramService.editMessageText(chatId, messageId, updatedText);
            } else {
                await conn.query('UPDATE invoices SET status = "UNPAID", updated_at = NOW() WHERE id = ?', [invoiceId]);
                await conn.query(
                    `UPDATE payments SET status = 'REJECTED', note = 'Admin báo sai số tiền qua Telegram', updated_at = NOW()
                     WHERE invoice_id = ? AND status = 'PENDING'`,
                    [invoiceId]
                );
                await conn.query(
                    'INSERT INTO audit_logs (user_id, action, details, ip_address) VALUES (NULL, ?, ?, ?)',
                    ['REJECT_PAYMENT_TELEGRAM', JSON.stringify({ invoiceId, chatId }), 'telegram-bot']
                );
                await conn.commit();

                await TelegramService.answerCallbackQuery(cq.id, `❌ Đã từ chối và trả ${invoice.room_number} về Chưa thanh toán.`);

                const updatedText =
                    `🔔 <b>THÔNG BÁO CHUYỂN KHOẢN (QLPhongTro PRO)</b>\n\n` +
                    `🏠 <b>Phòng:</b> ${invoice.room_number}\n` +
                    `💰 <b>Số tiền:</b> ${BillingService.formatCurrency(invoice.total_amount)}\n` +
                    `📅 <b>Kỳ:</b> Tháng ${invoice.payment_month}/${invoice.payment_year}\n\n` +
                    `❌ <b>ĐÃ TỪ CHỐI (Báo sai số tiền) lúc ${nowStr}. Hóa đơn đã trả về Chưa thanh toán.</b>`;

                await TelegramService.editMessageText(chatId, messageId, updatedText);
            }
        } catch (err) {
            await conn.rollback();
            console.error('[Telegram Callback Error]:', err.message);
            await TelegramService.answerCallbackQuery(cq.id, 'Có lỗi xảy ra khi xử lý!', true);
        } finally {
            conn.release();
        }
    }

    /**
     * Xử lý bộ lệnh tra cứu nhanh qua Telegram
     */
    static async handleCommand(message) {
        const chatId = message.chat.id;
        const rawText = message.text.trim();
        const [cmdRaw, ...args] = rawText.split(/\s+/);
        const cmd = cmdRaw.toLowerCase().split('@')[0];

        if (cmd === '/start' || cmd === '/help') {
            const reply =
                `🏠 <b>QLPhongTro PRO Bot</b>\n\n` +
                `Chat ID của bạn: <code>${chatId}</code>\n\n` +
                `📋 <b>Danh sách lệnh tra cứu nhanh cho Chủ nhà:</b>\n` +
                `• /thongke (hoặc /baocao) — Doanh thu & công nợ tháng này\n` +
                `• /no — Danh sách các phòng đang nợ / quá hạn\n` +
                `• /phong [số] — Xem chi tiết phòng (VD: <code>/phong 1</code>)\n` +
                `• /nhacno — Gửi tổng hợp nhắc nợ ngay lập tức`;
            await TelegramService.sendTelegramMessage(chatId, reply);
            return;
        }

        if (!TelegramService.isAdminChatId(chatId)) {
            await TelegramService.sendTelegramMessage(
                chatId,
                `⛔ Lệnh quản trị chỉ dành cho Chủ nhà.\nChat ID của bạn là: <code>${chatId}</code>`
            );
            return;
        }

        const now = new Date();
        const currentMonth = parseInt(process.env.PAYMENT_MONTH || (now.getMonth() + 1), 10);
        const currentYear = parseInt(process.env.PAYMENT_YEAR || now.getFullYear(), 10);

        if (cmd === '/thongke' || cmd === '/baocao') {
            const [[roomStats]] = await pool.query(`
                SELECT
                    COUNT(*) as total_rooms,
                    SUM(CASE WHEN status = 'OCCUPIED' THEN 1 ELSE 0 END) as occupied_rooms,
                    SUM(CASE WHEN status = 'VACANT' THEN 1 ELSE 0 END) as vacant_rooms
                FROM rooms
            `);

            const [[invStats]] = await pool.query(`
                SELECT
                    COUNT(*) as total_invoices,
                    COALESCE(SUM(CASE WHEN status = 'PAID' THEN total_amount ELSE 0 END), 0) as total_paid,
                    COALESCE(SUM(CASE WHEN status != 'PAID' THEN total_amount ELSE 0 END), 0) as total_unpaid,
                    SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) as paid_count,
                    SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_count,
                    SUM(CASE WHEN status = 'UNPAID' THEN 1 ELSE 0 END) as unpaid_count,
                    SUM(CASE WHEN status = 'OVERDUE' THEN 1 ELSE 0 END) as overdue_count
                FROM invoices
                WHERE payment_month = ? AND payment_year = ?
            `, [currentMonth, currentYear]);

            const msg =
                `📊 <b>BÁO CÁO DOANH THU THÁNG ${currentMonth}/${currentYear}</b>\n` +
                `━━━━━━━━━━━━━━━━━━━\n` +
                `🏠 Tổng phòng: <b>${roomStats.total_rooms}</b> (Đang thuê: ${roomStats.occupied_rooms} | Trống: ${roomStats.vacant_rooms})\n` +
                `📄 Hóa đơn đã lập: <b>${invStats.total_invoices}</b>\n\n` +
                `✅ <b>Đã thu:</b> ${BillingService.formatCurrency(invStats.total_paid)} (${invStats.paid_count || 0} phòng)\n` +
                `⏳ <b>Còn nợ:</b> ${BillingService.formatCurrency(invStats.total_unpaid)}\n` +
                `   • Chưa nộp: ${invStats.unpaid_count || 0} phòng\n` +
                `   • Chờ duyệt: ${invStats.pending_count || 0} phòng\n` +
                `   • Quá hạn: ${invStats.overdue_count || 0} phòng`;

            await TelegramService.sendTelegramMessage(chatId, msg);
            return;
        }

        if (cmd === '/no') {
            const [unpaid] = await pool.query(`
                SELECT i.*, r.room_number,
                       DATEDIFF(CURDATE(), i.due_date) as days_overdue
                FROM invoices i
                JOIN rooms r ON i.room_id = r.id
                WHERE i.status != 'PAID'
                ORDER BY i.payment_year DESC, i.payment_month DESC, r.id ASC
            `);

            if (unpaid.length === 0) {
                await TelegramService.sendTelegramMessage(chatId, '🎉 Tuyệt vời! Hiện tại <b>không có phòng nào đang nợ tiền</b>.');
                return;
            }

            let totalDebt = 0;
            const lines = unpaid.map(inv => {
                totalDebt += Number(inv.total_amount || 0);
                const statusIcon = inv.status === 'PENDING' ? '🟡 Chờ duyệt' : (inv.status === 'OVERDUE' || inv.days_overdue > 0 ? '🔴 Quá hạn' : '⚪ Chưa nộp');
                const overdueNote = inv.days_overdue > 0 ? ` <i>(trễ ${inv.days_overdue} ngày)</i>` : '';
                return `• <b>${inv.room_number}</b> (T${inv.payment_month}/${inv.payment_year}): <b>${BillingService.formatCurrency(inv.total_amount)}</b> — ${statusIcon}${overdueNote}`;
            });

            const msg =
                `📋 <b>DANH SÁCH PHÒNG ĐANG NỢ (${unpaid.length} hóa đơn)</b>\n` +
                `━━━━━━━━━━━━━━━━━━━\n` +
                lines.join('\n') +
                `\n━━━━━━━━━━━━━━━━━━━\n` +
                `💰 <b>Tổng công nợ:</b> ${BillingService.formatCurrency(totalDebt)}`;

            await TelegramService.sendTelegramMessage(chatId, msg);
            return;
        }

        if (cmd === '/phong') {
            const keyword = args.join(' ').trim();
            if (!keyword) {
                await TelegramService.sendTelegramMessage(chatId, '💡 Vui lòng nhập số phòng. Ví dụ: <code>/phong 1</code>');
                return;
            }

            const numMatch = /\d+/.exec(keyword);
            const [rooms] = await pool.query(`
                SELECT r.*, u.full_name as tenant_name, u.phone as tenant_phone, u.username as tenant_username
                FROM rooms r
                LEFT JOIN users u ON r.current_tenant_id = u.id
                WHERE r.room_number LIKE ? OR r.id = ?
                ORDER BY r.id ASC
                LIMIT 1
            `, [`%${keyword}%`, numMatch ? parseInt(numMatch[0], 10) : -1]);

            if (rooms.length === 0) {
                await TelegramService.sendTelegramMessage(chatId, `❌ Không tìm thấy phòng nào khớp với "<b>${keyword}</b>".`);
                return;
            }

            const room = rooms[0];
            const [invoices] = await pool.query(
                `SELECT * FROM invoices WHERE room_id = ? AND payment_month = ? AND payment_year = ? LIMIT 1`,
                [room.id, currentMonth, currentYear]
            );

            const statusLabel = room.status === 'OCCUPIED' ? '🟢 Đang thuê' : (room.status === 'VACANT' ? '⚪ Trống' : '🟡 Đang sửa');
            let msg =
                `🏠 <b>THÔNG TIN ${room.room_number.toUpperCase()}</b>\n` +
                `━━━━━━━━━━━━━━━━━━━\n` +
                `📌 Trạng thái: ${statusLabel}\n` +
                `💵 Giá gốc: ${BillingService.formatCurrency(room.base_price)}\n` +
                `👤 Khách thuê: ${room.tenant_name ? `${room.tenant_name} (<code>${room.tenant_username}</code>)` : '<i>Chưa có khách</i>'}\n` +
                `📞 SĐT: ${room.tenant_phone || 'Chưa cập nhật'}\n`;

            if (invoices.length > 0) {
                const inv = invoices[0];
                msg +=
                    `\n📄 <b>Hóa đơn Tháng ${currentMonth}/${currentYear} (${inv.status}):</b>\n` +
                    `• Tiền phòng: ${BillingService.formatCurrency(inv.room_fee)}\n` +
                    `• Điện: ${inv.electricity_start} → ${inv.electricity_end} (${inv.electricity_units} kWh = ${BillingService.formatCurrency(inv.electricity_fee)})\n` +
                    `• Nước: ${BillingService.formatCurrency(inv.water_fee)}\n` +
                    `• <b>Tổng cộng: ${BillingService.formatCurrency(inv.total_amount)}</b>`;
            } else {
                msg += `\n📄 <i>Chưa lập hóa đơn cho Tháng ${currentMonth}/${currentYear}.</i>`;
            }

            await TelegramService.sendTelegramMessage(chatId, msg);
            return;
        }

        if (cmd === '/nhacno') {
            const sent = await SchedulerService.sendDebtReminderSummary(true);
            if (!sent) {
                await TelegramService.sendTelegramMessage(chatId, '🎉 Tất cả các phòng kỳ hiện tại đều đã thanh toán đủ!');
            }
            return;
        }

        await TelegramService.sendTelegramMessage(
            chatId,
            '❓ Lệnh chưa được hỗ trợ. Gõ /help để xem danh sách lệnh.'
        );
    }
}

module.exports = TelegramBotHandler;

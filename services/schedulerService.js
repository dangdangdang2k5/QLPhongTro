const { pool } = require('../config/database');
const BillingService = require('./billingService');
const TelegramService = require('./telegramService');

function getVnDateParts() {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false
    });
    const parts = Object.fromEntries(formatter.formatToParts(now).map(p => [p.type, p.value]));
    return {
        dateStr: `${parts.year}-${parts.month}-${parts.day}`,
        year: parseInt(parts.year, 10),
        month: parseInt(parts.month, 10),
        day: parseInt(parts.day, 10),
        hour: parseInt(parts.hour, 10)
    };
}

class SchedulerService {
    /**
     * Gửi tổng hợp nhắc nợ các phòng chưa thanh toán trong kỳ hiện tại
     */
    static async sendDebtReminderSummary(isManual = false) {
        const adminChatId = process.env.ADMIN_TELEGRAM_CHAT_ID;
        if (!adminChatId) return false;

        const vn = getVnDateParts();
        const month = parseInt(process.env.PAYMENT_MONTH || vn.month, 10);
        const year = parseInt(process.env.PAYMENT_YEAR || vn.year, 10);
        const marker = `REMINDER_25_${year}_${month}`;

        if (!isManual) {
            const [sentToday] = await pool.query(
                "SELECT id FROM notifications WHERE channel = 'TELEGRAM_CRON' AND error_log = ? LIMIT 1",
                [marker]
            );
            if (sentToday.length > 0) return false;
        }

        const [unpaid] = await pool.query(`
            SELECT i.*, r.room_number
            FROM invoices i
            JOIN rooms r ON i.room_id = r.id
            WHERE i.payment_month = ? AND i.payment_year = ? AND i.status != 'PAID'
            ORDER BY r.id ASC
        `, [month, year]);

        if (unpaid.length === 0) return false;

        let totalDebt = 0;
        const roomNames = unpaid.map(inv => {
            totalDebt += Number(inv.total_amount || 0);
            return `<b>${inv.room_number}</b> (${BillingService.formatCurrency(inv.total_amount)})`;
        });

        const msg =
            `📅 <b>NHẮC NHỞ THU TIỀN PHÒNG THÁNG ${month}/${year}</b>\n\n` +
            `Hiện còn ${roomNames.join(', ')} chưa hoàn tất thanh toán.\n` +
            `💰 <b>Tổng nợ cần thu:</b> ${BillingService.formatCurrency(totalDebt)}`;

        const ok = await TelegramService.sendTelegramMessage(adminChatId, msg);
        if (ok && !isManual) {
            await pool.query(
                "INSERT INTO notifications (invoice_id, channel, recipient, message, status, error_log) VALUES (NULL, 'TELEGRAM_CRON', ?, ?, 'SENT', ?)",
                [adminChatId, msg, marker]
            );
        }
        return ok;
    }

    /**
     * Kiểm tra các hóa đơn quá hạn (due_date < hôm nay) và cảnh báo Admin mỗi ngày 1 lần
     */
    static async checkAndAlertOverdue() {
        const adminChatId = process.env.ADMIN_TELEGRAM_CHAT_ID;
        const vn = getVnDateParts();
        const marker = `OVERDUE_${vn.dateStr}`;

        // Tự động chuyển hóa đơn UNPAID đã qua hạn sang OVERDUE
        await pool.query(
            `UPDATE invoices SET status = 'OVERDUE', updated_at = NOW()
             WHERE status = 'UNPAID' AND due_date IS NOT NULL AND due_date < ?`,
            [vn.dateStr]
        );

        if (!adminChatId) return;

        const [alreadyAlerted] = await pool.query(
            "SELECT id FROM notifications WHERE channel = 'TELEGRAM_CRON' AND error_log = ? LIMIT 1",
            [marker]
        );
        if (alreadyAlerted.length > 0) return;

        const [overdueList] = await pool.query(`
            SELECT i.*, r.room_number, DATEDIFF(?, i.due_date) as days_late
            FROM invoices i
            JOIN rooms r ON i.room_id = r.id
            WHERE i.status = 'OVERDUE'
            ORDER BY r.id ASC
        `, [vn.dateStr]);

        if (overdueList.length === 0) return;

        let totalOverdue = 0;
        const lines = overdueList.map(inv => {
            totalOverdue += Number(inv.total_amount || 0);
            return `• <b>${inv.room_number}</b> (T${inv.payment_month}/${inv.payment_year}): ${BillingService.formatCurrency(inv.total_amount)} — trễ <b>${inv.days_late} ngày</b>`;
        });

        const msg =
            `🚨 <b>CẢNH BÁO HÓA ĐƠN QUÁ HẠN (${vn.dateStr})</b>\n\n` +
            lines.join('\n') +
            `\n\n💰 <b>Tổng tiền quá hạn:</b> ${BillingService.formatCurrency(totalOverdue)}`;

        const ok = await TelegramService.sendTelegramMessage(adminChatId, msg);
        if (ok) {
            await pool.query(
                "INSERT INTO notifications (invoice_id, channel, recipient, message, status, error_log) VALUES (NULL, 'TELEGRAM_CRON', ?, ?, 'SENT', ?)",
                [adminChatId, msg, marker]
            );
        }
    }

    static async runScheduledChecks() {
        try {
            const vn = getVnDateParts();
            if (vn.hour >= 8) {
                await this.checkAndAlertOverdue();
                if (vn.day === 25) {
                    await this.sendDebtReminderSummary(false);
                }
            }
        } catch (err) {
            console.error('[Scheduler Error]:', err.message);
        }
    }

    static start() {
        // Kiểm tra lần đầu sau 15 giây, sau đó mỗi 60 phút
        setTimeout(() => this.runScheduledChecks(), 15000);
        setInterval(() => this.runScheduledChecks(), 60 * 60 * 1000);
        console.log('[Scheduler] ⏰ Đã bật lịch tự động nhắc nợ ngày 25 & cảnh báo quá hạn.');
    }
}

module.exports = SchedulerService;

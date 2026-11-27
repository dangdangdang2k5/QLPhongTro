require('dotenv').config();

class TelegramService {
    static getBotToken() {
        return (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    }

    /**
     * Tách danh sách Chat ID (phân cách bởi dấu phẩy, chấm phẩy hoặc khoảng trắng)
     */
    static parseChatIds(chatIdsInput) {
        if (!chatIdsInput) return [];
        if (Array.isArray(chatIdsInput)) return chatIdsInput.map(id => String(id).trim()).filter(Boolean);
        return String(chatIdsInput).split(/[,;\s]+/).map(id => id.trim()).filter(Boolean);
    }

    /**
     * Kiểm tra một Chat ID có thuộc danh sách Admin được phép thao tác bot không
     */
    static isAdminChatId(chatId) {
        const adminIds = this.parseChatIds(process.env.ADMIN_TELEGRAM_CHAT_ID);
        return adminIds.includes(String(chatId).trim());
    }

    static async callApi(method, payload = {}, timeoutMs = 10000) {
        const token = this.getBotToken();
        if (!token) return null;

        try {
            const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(timeoutMs)
            });
            return await response.json();
        } catch (err) {
            console.error(`[Telegram] Lỗi gọi ${method}:`, err.message);
            return null;
        }
    }

    /**
     * Gửi tin nhắn Telegram thông báo chuẩn HTML tới một hoặc nhiều người nhận
     */
    static async sendTelegramMessage(chatId, message, parseMode = 'HTML') {
        const token = this.getBotToken();
        if (!token) {
            console.log('[Telegram] TELEGRAM_BOT_TOKEN chưa được cấu hình.');
            return false;
        }

        const chatIds = this.parseChatIds(chatId);
        if (chatIds.length === 0) {
            console.log('[Telegram] Chat ID không hợp lệ.');
            return false;
        }

        let atLeastOneSuccess = false;
        for (const cid of chatIds) {
            const data = await this.callApi('sendMessage', {
                chat_id: cid,
                text: message,
                parse_mode: parseMode
            });
            if (data && data.ok) {
                atLeastOneSuccess = true;
                console.log(`[Telegram] Đã gửi thông báo thành công tới Chat ID: ${cid}`);
            } else if (data) {
                console.error(`[Telegram] Lỗi Telegram API: ${data.description}`);
            }
        }
        return atLeastOneSuccess;
    }

    /**
     * Gửi tin nhắn kèm nút bấm 1 dòng URL (tương thích ngược)
     */
    static async sendTelegramMessageWithButton(chatId, message, buttonText, buttonUrl, parseMode = 'HTML') {
        return this.sendTelegramMessageWithKeyboard(
            chatId,
            message,
            [[{ text: buttonText, url: buttonUrl }]],
            parseMode
        );
    }

    /**
     * Gửi tin nhắn kèm Inline Keyboard tùy chỉnh (nhiều hàng, callback_data hoặc url)
     */
    static async sendTelegramMessageWithKeyboard(chatId, message, inlineKeyboard, parseMode = 'HTML') {
        const token = this.getBotToken();
        if (!token) {
            console.log('[Telegram] TELEGRAM_BOT_TOKEN chưa được cấu hình.');
            return false;
        }

        const chatIds = this.parseChatIds(chatId);
        if (chatIds.length === 0) return false;

        let atLeastOneSuccess = false;
        for (const cid of chatIds) {
            const data = await this.callApi('sendMessage', {
                chat_id: cid,
                text: message,
                parse_mode: parseMode,
                reply_markup: { inline_keyboard: inlineKeyboard }
            });
            if (data && data.ok) {
                atLeastOneSuccess = true;
                console.log(`[Telegram] Gửi tin nhắn kèm nút bấm tới Chat ID: ${cid} thành công.`);
            } else if (data) {
                console.error(`[Telegram] Lỗi Telegram API: ${data.description}`);
            }
        }
        return atLeastOneSuccess;
    }

    /**
     * Phản hồi popup nhỏ khi Admin bấm Inline Button
     */
    static async answerCallbackQuery(callbackQueryId, text, showAlert = false) {
        return this.callApi('answerCallbackQuery', {
            callback_query_id: callbackQueryId,
            text,
            show_alert: showAlert
        });
    }

    /**
     * Sửa nội dung tin nhắn cũ (ví dụ cập nhật trạng thái sau khi Admin duyệt 1-chạm)
     */
    static async editMessageText(chatId, messageId, newText, inlineKeyboard = null, parseMode = 'HTML') {
        const payload = {
            chat_id: chatId,
            message_id: messageId,
            text: newText,
            parse_mode: parseMode
        };
        if (inlineKeyboard) {
            payload.reply_markup = { inline_keyboard: inlineKeyboard };
        } else {
            payload.reply_markup = { inline_keyboard: [] };
        }
        return this.callApi('editMessageText', payload);
    }

    /**
     * Đăng ký danh sách menu lệnh hiển thị trong Telegram
     */
    static async setMyCommands() {
        return this.callApi('setMyCommands', {
            commands: [
                { command: 'thongke', description: 'Xem doanh thu & công nợ tháng này' },
                { command: 'no', description: 'Danh sách phòng đang nợ / quá hạn' },
                { command: 'phong', description: 'Tra cứu chi tiết 1 phòng (VD: /phong 1)' },
                { command: 'nhacno', description: 'Gửi tổng hợp nhắc nợ ngay lập tức' },
                { command: 'help', description: 'Hướng dẫn sử dụng Bot' }
            ]
        });
    }

    /**
     * Kích hoạt Webhook với Telegram API (yêu cầu HTTPS)
     */
    static async setWebhook(webhookUrl) {
        const data = await this.callApi('setWebhook', { url: webhookUrl });
        return Boolean(data && data.ok === true);
    }

    /**
     * Bắt đầu Long Polling để nhận lệnh (/thongke, /no, /phong) và nút bấm 1-chạm
     * Hoạt động ổn định kể cả khi server chạy HTTP không có SSL
     */
    static async startPolling(onUpdate) {
        const token = this.getBotToken();
        if (!token) {
            console.log('[Telegram Polling] Bỏ qua vì chưa có TELEGRAM_BOT_TOKEN.');
            return;
        }

        // Xóa webhook cũ (nếu có) để getUpdates hoạt động không bị xung đột
        await this.callApi('deleteWebhook', { drop_pending_updates: false });
        await this.setMyCommands();

        console.log('[Telegram Polling] 🤖 Bot đã sẵn sàng lắng nghe lệnh & nút duyệt 1-chạm!');

        let offset = 0;
        const pollLoop = async () => {
            try {
                const data = await this.callApi(
                    'getUpdates',
                    { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
                    35000
                );

                if (data && data.ok && Array.isArray(data.result)) {
                    for (const update of data.result) {
                        offset = update.update_id + 1;
                        try {
                            await onUpdate(update);
                        } catch (err) {
                            console.error('[Telegram Bot Handler Error]:', err.message);
                        }
                    }
                }
            } catch (err) {
                console.error('[Telegram Polling Error]:', err.message);
                await new Promise(r => setTimeout(r, 3000));
            }
            setImmediate(pollLoop);
        };

        pollLoop();
    }
}

module.exports = TelegramService;

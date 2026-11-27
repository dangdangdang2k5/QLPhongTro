const fs = require('fs');
const PDFDocument = require('pdfkit');
const { pool } = require('../config/database');
const BillingService = require('../services/billingService');

const FONT_CANDIDATES = [
    { regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' },
    { regular: 'C:\\Windows\\Fonts\\arial.ttf', bold: 'C:\\Windows\\Fonts\\arialbd.ttf' }
];

function findUnicodeFonts() {
    for (const pair of FONT_CANDIDATES) {
        if (fs.existsSync(pair.regular)) {
            return {
                regular: pair.regular,
                bold: fs.existsSync(pair.bold) ? pair.bold : pair.regular
            };
        }
    }
    return null;
}

function stripVietnameseTones(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D');
}

class ReportController {
    /**
     * Xuất hóa đơn ra định dạng PDF (Hỗ trợ đầy đủ tiếng Việt có dấu Unicode)
     */
    static async exportInvoicePdf(req, res, next) {
        try {
            const invoiceId = parseInt(req.params.id, 10);
            const [invoices] = await pool.query(`
                SELECT i.*, r.room_number, u.full_name as tenant_name, u.phone as tenant_phone
                FROM invoices i
                JOIN rooms r ON i.room_id = r.id
                LEFT JOIN users u ON r.current_tenant_id = u.id
                WHERE i.id = ?
            `, [invoiceId]);

            if (invoices.length === 0) {
                return res.status(404).send('Không tìm thấy hóa đơn.');
            }

            const invoice = invoices[0];
            const [items] = await pool.query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);

            const doc = new PDFDocument({ margin: 50, size: 'A4' });
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `inline; filename=HoaDon_${invoice.invoice_code}.pdf`);
            doc.pipe(res);

            const unicodeFonts = findUnicodeFonts();
            const hasUnicode = Boolean(unicodeFonts);
            if (hasUnicode) {
                doc.registerFont('Regular', unicodeFonts.regular);
                doc.registerFont('Bold', unicodeFonts.bold);
            }
            const t = (text) => (hasUnicode ? String(text || '') : stripVietnameseTones(text));
            const useRegular = () => doc.font(hasUnicode ? 'Regular' : 'Helvetica');
            const useBold = () => doc.font(hasUnicode ? 'Bold' : 'Helvetica-Bold');

            // Header
            useBold().fontSize(20).text(t('HÓA ĐƠN TIỀN PHÒNG TRỌ'), { align: 'center' });
            doc.moveDown(0.5);
            useRegular().fontSize(12).text(t(`Mã hóa đơn: ${invoice.invoice_code}`), { align: 'center' });
            doc.text(t(`Kỳ thanh toán: Tháng ${invoice.payment_month}/${invoice.payment_year}`), { align: 'center' });
            doc.moveDown(1.5);

            // Thông tin phòng & khách thuê
            useBold().fontSize(14).text(t(`Phòng: ${invoice.room_number}`));
            useRegular().fontSize(11);
            if (invoice.tenant_name) {
                doc.text(t(`Khách thuê: ${invoice.tenant_name} - SĐT: ${invoice.tenant_phone || 'N/A'}`));
            }
            doc.text(t(`Trạng thái: ${invoice.status}`));
            doc.moveDown(1);

            // Bảng chi tiết
            useBold().fontSize(12).text(t('CHI TIẾT CÁC KHOẢN PHÍ:'), { underline: true });
            doc.moveDown(0.5);

            useRegular().fontSize(11);
            items.forEach((item, index) => {
                doc.text(t(`${index + 1}. ${item.item_name}: ${BillingService.formatCurrency(item.amount)}`));
            });

            doc.moveDown(1);
            useBold().fontSize(14).text(t(`TỔNG CỘNG: ${BillingService.formatCurrency(invoice.total_amount)}`));
            doc.moveDown(1.5);

            // Thông tin ngân hàng
            useBold().fontSize(10).text(t('THÔNG TIN CHUYỂN KHOẢN (MB BANK):'));
            useRegular().fontSize(10);
            doc.text(t(`Ngân hàng: ${process.env.BANK_NAME || 'MB Bank'}`));
            doc.text(t(`Số tài khoản: ${process.env.BANK_ACCOUNT || '0942216511'}`));
            doc.text(t(`Chủ tài khoản: ${process.env.BANK_ACCOUNT_NAME || 'HOANG MINH DANG'}`));
            doc.text(t(`Nội dung: TIEN PHONG ${invoice.room_id} THANG ${invoice.payment_month}/${invoice.payment_year}`));
            doc.moveDown(2);

            useRegular().fontSize(9).text(t('Cảm ơn quý khách đã thanh toán đúng hạn!'), { align: 'center' });

            doc.end();
        } catch (err) {
            next(err);
        }
    }
}

module.exports = ReportController;

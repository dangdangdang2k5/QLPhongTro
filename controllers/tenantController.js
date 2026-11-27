const bcrypt = require('bcrypt');
const { pool } = require('../config/database');

const DEFAULT_TENANT_PASSWORD = process.env.DEFAULT_TENANT_PASSWORD || 'phong123';

class TenantController {
    /**
     * Tính username gợi ý tiếp theo dạng khach1, khach2, ...
     */
    static async getNextSuggestedUsername() {
        const [rows] = await pool.query(
            "SELECT username FROM users WHERE role = 'TENANT' AND username LIKE 'khach%'"
        );
        let maxNum = 0;
        for (const row of rows) {
            const match = /^khach(\d+)$/i.exec(row.username);
            if (match) {
                const num = parseInt(match[1], 10);
                if (num > maxNum) maxNum = num;
            }
        }
        return `khach${maxNum + 1}`;
    }

    /**
     * Danh sách khách thuê (Admin View)
     */
    static async listTenants(req, res, next) {
        try {
            const [tenants] = await pool.query(`
                SELECT u.id, u.username, u.full_name, u.phone, u.created_at,
                       r.id as room_id, r.room_number
                FROM users u
                LEFT JOIN rooms r ON r.current_tenant_id = u.id
                WHERE u.role = 'TENANT'
                ORDER BY u.id ASC
            `);

            const [rooms] = await pool.query(`
                SELECT id, room_number, status, current_tenant_id
                FROM rooms
                ORDER BY id ASC
            `);

            const suggestedUsername = await TenantController.getNextSuggestedUsername();

            res.render('admin_tenants', {
                title: 'Quản Lý Khách Thuê - QLPhongTro PRO',
                tenants,
                rooms,
                suggestedUsername,
                defaultPassword: DEFAULT_TENANT_PASSWORD,
                user: req.session.user,
                msg: req.query.msg || null,
                createdUser: req.query.u || null,
                error: req.query.error || null
            });
        } catch (err) {
            next(err);
        }
    }

    /**
     * Thêm khách thuê mới (tự động gợi ý khach1, khach2... & mật khẩu mặc định)
     */
    static async createTenant(req, res, next) {
        try {
            let { username, password, full_name, phone, room_id } = req.body;

            username = (username || '').trim();
            if (!username) {
                username = await TenantController.getNextSuggestedUsername();
            }

            password = (password || '').trim() || DEFAULT_TENANT_PASSWORD;
            full_name = (full_name || '').trim() || `Khách thuê (${username})`;
            phone = (phone || '').trim() || null;

            const [existing] = await pool.query('SELECT id FROM users WHERE username = ?', [username]);
            if (existing.length > 0) {
                return res.redirect(`/admin/tenants?error=${encodeURIComponent(`Tên đăng nhập "${username}" đã tồn tại.`)}`);
            }

            const passwordHash = await bcrypt.hash(password, 10);
            const [result] = await pool.query(
                `INSERT INTO users (username, password_hash, full_name, phone, role)
                 VALUES (?, ?, ?, ?, 'TENANT')`,
                [username, passwordHash, full_name, phone]
            );

            const newTenantId = result.insertId;

            if (room_id) {
                const roomIdInt = parseInt(room_id, 10);
                if (!isNaN(roomIdInt)) {
                    await pool.query(
                        `UPDATE rooms SET current_tenant_id = ?, status = 'OCCUPIED' WHERE id = ?`,
                        [newTenantId, roomIdInt]
                    );
                }
            }

            await pool.query(
                'INSERT INTO audit_logs (user_id, action, details, ip_address) VALUES (?, ?, ?, ?)',
                [req.session.user.id, 'CREATE_TENANT', JSON.stringify({ tenantId: newTenantId, username, room_id }), req.ip]
            );

            res.redirect(`/admin/tenants?msg=created&u=${encodeURIComponent(username)}`);
        } catch (err) {
            next(err);
        }
    }

    /**
     * Cập nhật thông tin, tài khoản & mật khẩu khách thuê
     */
    static async updateTenant(req, res, next) {
        try {
            const tenantId = parseInt(req.params.id, 10);
            let { username, password, full_name, phone, room_id } = req.body;

            username = (username || '').trim();
            full_name = (full_name || '').trim();
            phone = (phone || '').trim() || null;
            password = (password || '').trim();

            if (!username || !full_name) {
                return res.redirect(`/admin/tenants?error=${encodeURIComponent('Tên đăng nhập và họ tên không được để trống.')}`);
            }

            const [dup] = await pool.query(
                'SELECT id FROM users WHERE username = ? AND id != ?',
                [username, tenantId]
            );
            if (dup.length > 0) {
                return res.redirect(`/admin/tenants?error=${encodeURIComponent(`Tên đăng nhập "${username}" đã được sử dụng.`)}`);
            }

            if (password) {
                const passwordHash = await bcrypt.hash(password, 10);
                await pool.query(
                    `UPDATE users SET username = ?, password_hash = ?, full_name = ?, phone = ?
                     WHERE id = ? AND role = 'TENANT'`,
                    [username, passwordHash, full_name, phone, tenantId]
                );
            } else {
                await pool.query(
                    `UPDATE users SET username = ?, full_name = ?, phone = ?
                     WHERE id = ? AND role = 'TENANT'`,
                    [username, full_name, phone, tenantId]
                );
            }

            // Cập nhật gán phòng
            await pool.query(
                `UPDATE rooms SET current_tenant_id = NULL, status = 'VACANT' WHERE current_tenant_id = ?`,
                [tenantId]
            );
            if (room_id) {
                const roomIdInt = parseInt(room_id, 10);
                if (!isNaN(roomIdInt)) {
                    await pool.query(
                        `UPDATE rooms SET current_tenant_id = ?, status = 'OCCUPIED' WHERE id = ?`,
                        [tenantId, roomIdInt]
                    );
                }
            }

            await pool.query(
                'INSERT INTO audit_logs (user_id, action, details, ip_address) VALUES (?, ?, ?, ?)',
                [req.session.user.id, 'UPDATE_TENANT', JSON.stringify({ tenantId, username, passwordChanged: Boolean(password), room_id }), req.ip]
            );

            res.redirect('/admin/tenants?msg=updated');
        } catch (err) {
            next(err);
        }
    }

    /**
     * Xóa một khách thuê
     */
    static async deleteTenant(req, res, next) {
        try {
            const tenantId = parseInt(req.params.id, 10);

            await pool.query(
                `UPDATE rooms SET current_tenant_id = NULL, status = 'VACANT' WHERE current_tenant_id = ?`,
                [tenantId]
            );

            await pool.query("DELETE FROM users WHERE id = ? AND role = 'TENANT'", [tenantId]);

            await pool.query(
                'INSERT INTO audit_logs (user_id, action, details, ip_address) VALUES (?, ?, ?, ?)',
                [req.session.user.id, 'DELETE_TENANT', JSON.stringify({ tenantId }), req.ip]
            );

            res.redirect('/admin/tenants?msg=deleted');
        } catch (err) {
            next(err);
        }
    }

    /**
     * Xóa toàn bộ khách thuê để demo lại từ đầu
     */
    static async deleteAllTenants(req, res, next) {
        try {
            await pool.query("UPDATE rooms SET current_tenant_id = NULL, status = 'VACANT'");
            const [result] = await pool.query("DELETE FROM users WHERE role = 'TENANT'");

            await pool.query(
                'INSERT INTO audit_logs (user_id, action, details, ip_address) VALUES (?, ?, ?, ?)',
                [req.session.user.id, 'DELETE_ALL_TENANTS', JSON.stringify({ deletedCount: result.affectedRows }), req.ip]
            );

            res.redirect('/admin/tenants?msg=cleared');
        } catch (err) {
            next(err);
        }
    }
}

module.exports = TenantController;

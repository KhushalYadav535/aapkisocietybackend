const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { getDb } = require('../config/database');
const { pool, isPostgresEnabled, ensurePlatformSchema } = require('../config/postgres');
const { normalizeRole, canAssignRole } = require('../constants/roles');
const { logAudit } = require('./audit.controller');

const safeUser = (u) => ({
  id: u.id,
  email: u.email,
  first_name: u.first_name,
  last_name: u.last_name,
  phone: u.phone,
  role: u.role,
  society_id: u.society_id,
  flat_number: u.flat_number,
  wing: u.wing,
  resident_type: u.resident_type || 'OWNER',
  owner_id: u.owner_id || null,
  owner_name: u.owner_name || null,
  owner_phone: u.owner_phone || null,
  owner_email: u.owner_email || null,
  is_active: u.is_active,
  created_at: u.created_at
});

const ensureMemberResidentColumns = async () => {
  if (!isPostgresEnabled) return;
  try {
    await pool.query(`ALTER TABLE platform.users ADD COLUMN IF NOT EXISTS resident_type TEXT DEFAULT 'OWNER'`);
    await pool.query(`ALTER TABLE platform.users ADD COLUMN IF NOT EXISTS owner_id TEXT`);
    await pool.query(`ALTER TABLE platform.users ADD COLUMN IF NOT EXISTS owner_name TEXT`);
    await pool.query(`ALTER TABLE platform.users ADD COLUMN IF NOT EXISTS owner_phone TEXT`);
    await pool.query(`ALTER TABLE platform.users ADD COLUMN IF NOT EXISTS owner_email TEXT`);
  } catch (_) {}
};

exports.getAll = (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 1000, 2000);
    const offset = (page - 1) * limit;

    if (isPostgresEnabled) {
      return (async () => {
        await ensureMemberResidentColumns();
        const cols = 'id,email,first_name,last_name,phone,role,society_id,flat_number,wing,resident_type,owner_id,owner_name,owner_phone,owner_email,is_active,created_at';
        let query, countQuery, params, countParams;
        if (req.user.role !== 'PLATFORM_ADMIN') {
          if (!req.user.society_id) {
            return res.json({ members: [], pagination: { page, limit, total: 0, pages: 0 } });
          }
          query = `SELECT ${cols} FROM platform.users WHERE society_id = $1 ORDER BY flat_number ASC LIMIT $2 OFFSET $3`;
          countQuery = 'SELECT COUNT(*)::int AS total FROM platform.users WHERE society_id = $1';
          params = [req.user.society_id, limit, offset];
          countParams = [req.user.society_id];
        } else {
          query = `SELECT ${cols} FROM platform.users ORDER BY created_at DESC LIMIT $1 OFFSET $2`;
          countQuery = 'SELECT COUNT(*)::int AS total FROM platform.users';
          params = [limit, offset];
          countParams = [];
        }
        const [r, cR] = await Promise.all([
          pool.query(query, params),
          pool.query(countQuery, countParams)
        ]);
        const total = cR.rows[0]?.total || 0;
        return res.json({ members: r.rows.map(safeUser), pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
      })().catch((err) => {
        console.error('Failed to fetch members:', err);
        return res.status(500).json({ error: 'Failed to fetch members' });
      });
    }
    const db = getDb();
    let members;
    if (req.user.role === 'PLATFORM_ADMIN') {
      members = db.get('users').sortBy('created_at').reverse().value().map(safeUser);
    } else if (!req.user.society_id) {
      members = [];
    } else {
      members = db.get('users').filter({ society_id: req.user.society_id }).sortBy('flat_number').value().map(safeUser);
    }
    const total = members.length;
    const paginated = members.slice(offset, offset + limit);
    res.json({ members: paginated, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch members' });
  }
};

exports.getById = (req, res) => {
  try {
    if (isPostgresEnabled) {
      return (async () => {
        let query = 'SELECT * FROM platform.users WHERE id = $1';
        let params = [req.params.id];
        if (req.user.role !== 'PLATFORM_ADMIN') {
          query += ' AND society_id = $2';
          params.push(req.user.society_id);
        }
        const r = await pool.query(query + ' LIMIT 1', params);
        const member = r.rows[0];
        if (!member) return res.status(404).json({ error: 'Member not found' });
        return res.json({ member: safeUser(member) });
      })().catch(() => res.status(500).json({ error: 'Failed to fetch member' }));
    }
    const db = getDb();
    const member = db.get('users').find({ id: req.params.id }).value();
    if (!member) return res.status(404).json({ error: 'Member not found' });
    if (req.user.role !== 'PLATFORM_ADMIN' && member.society_id !== req.user.society_id) {
      return res.status(403).json({ error: 'Cross-tenant access denied' });
    }
    res.json({ member: safeUser(member) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch member' });
  }
};

exports.create = async (req, res) => {
  try {
    const {
      email, first_name, last_name, phone, role, flat_number, wing, password,
      resident_type, owner_id, owner_name, owner_phone, owner_email
    } = req.body;
    const normalizedRole = normalizeRole(role || 'RESIDENT');
    const normalizedResidentType = ['OWNER', 'TENANT', 'OWNER_FAMILY'].includes(String(resident_type || '').toUpperCase())
      ? String(resident_type).toUpperCase()
      : 'OWNER';
    if (!canAssignRole(req.user.role, normalizedRole)) {
      return res.status(403).json({ error: `You cannot assign role: ${normalizedRole}` });
    }
    if (isPostgresEnabled) {
      await ensureMemberResidentColumns();
      const r = await pool.query('SELECT id FROM platform.users WHERE email = $1 LIMIT 1', [email]);
      if (r.rows[0]) return res.status(409).json({ error: 'Email already registered' });
    } else {
      const db = getDb();
      const existing = db.get('users').find({ email }).value();
      if (existing) return res.status(409).json({ error: 'Email already registered' });
    }

    let resolvedOwnerName = owner_name ? String(owner_name).trim() : null;
    let resolvedOwnerPhone = owner_phone ? String(owner_phone).trim() : null;
    let resolvedOwnerEmail = owner_email ? String(owner_email).trim() : null;
    const resolvedOwnerId = owner_id ? String(owner_id).trim() : null;

    if (normalizedResidentType === 'TENANT' && resolvedOwnerId && !resolvedOwnerName && isPostgresEnabled) {
      const ownerR = await pool.query('SELECT first_name, last_name, phone, email FROM platform.users WHERE id = $1 LIMIT 1', [resolvedOwnerId]);
      if (ownerR.rows[0]) {
        const o = ownerR.rows[0];
        resolvedOwnerName = `${o.first_name || ''} ${o.last_name || ''}`.trim() || null;
        resolvedOwnerPhone = resolvedOwnerPhone || o.phone || null;
        resolvedOwnerEmail = resolvedOwnerEmail || o.email || null;
      }
    }

    const plaintext = String(password || '').trim();
    const effectivePassword = plaintext.length >= 6 ? plaintext : 'Welcome@123';
    const passwordHash = await bcrypt.hash(effectivePassword, 12);
    const now = new Date().toISOString();
    const newUser = {
      id: uuidv4(), email, password: passwordHash, first_name, last_name,
      phone: phone || null, role: normalizedRole, society_id: req.user.society_id,
      flat_number, wing: wing || null,
      resident_type: normalizedResidentType,
      owner_id: normalizedResidentType === 'OWNER' ? null : resolvedOwnerId,
      owner_name: normalizedResidentType === 'OWNER' ? null : resolvedOwnerName,
      owner_phone: normalizedResidentType === 'OWNER' ? null : resolvedOwnerPhone,
      owner_email: normalizedResidentType === 'OWNER' ? null : resolvedOwnerEmail,
      is_active: 1, is_verified: 1, mfa_enabled: 0,
      avatar_url: null, created_at: now, updated_at: now
    };
    if (isPostgresEnabled) {
      await pool.query(
        `INSERT INTO platform.users (id,email,password,first_name,last_name,phone,role,society_id,flat_number,wing,resident_type,owner_id,owner_name,owner_phone,owner_email,is_active,is_verified,mfa_enabled,avatar_url,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
        [
          newUser.id, newUser.email, newUser.password, newUser.first_name, newUser.last_name,
          newUser.phone, newUser.role, newUser.society_id, newUser.flat_number, newUser.wing,
          newUser.resident_type, newUser.owner_id, newUser.owner_name, newUser.owner_phone, newUser.owner_email,
          newUser.is_active, newUser.is_verified, newUser.mfa_enabled, newUser.avatar_url, newUser.created_at, newUser.updated_at
        ]
      );
      if (flat_number && req.user.society_id) {
        const occType = normalizedResidentType === 'TENANT' ? 'TENANT_OCCUPIED' : 'SELF_OCCUPIED';
        await pool.query(
          `UPDATE platform.flats SET occupancy_type = $1, is_occupied = 1 WHERE society_id = $2 AND flat_number = $3`,
          [occType, req.user.society_id, flat_number]
        ).catch(() => {});
      }
    } else {
      const db = getDb();
      db.get('users').push(newUser).write();
    }
    await logAudit(req, 'MEMBER_CREATED', 'USER', newUser.id, null, { email: newUser.email, role: newUser.role, flat_number: newUser.flat_number });
    res.status(201).json({
      member: safeUser(newUser),
      message: plaintext.length >= 6
        ? 'Member created.'
        : 'Member created with default password: Welcome@123'
    });
  } catch (error) {
    console.error('Create member error:', error);
    res.status(500).json({ error: 'Failed to create member' });
  }
};

exports.update = (req, res) => {
  try {
    if (req.body.role !== undefined) {
      const normalizedRole = normalizeRole(req.body.role);
      if (!canAssignRole(req.user.role, normalizedRole)) {
        return res.status(403).json({ error: `You cannot assign role: ${normalizedRole}` });
      }
      req.body.role = normalizedRole;
    }

    if (isPostgresEnabled) {
      return (async () => {
        await ensureMemberResidentColumns();
        if (req.body.email !== undefined) {
          const emailTrimmed = String(req.body.email).trim().toLowerCase();
          if (!emailTrimmed) return res.status(400).json({ error: 'Valid email required' });
          const dup = await pool.query('SELECT id FROM platform.users WHERE LOWER(email) = $1 AND id <> $2 LIMIT 1', [emailTrimmed, req.params.id]);
          if (dup.rows[0]) return res.status(409).json({ error: 'Email already registered to another member' });
          req.body.email = emailTrimmed;
        }
        const fields = ['email', 'first_name', 'last_name', 'phone', 'role', 'flat_number', 'wing', 'resident_type', 'owner_id', 'owner_name', 'owner_phone', 'owner_email'];
        const setParts = [];
        const values = [];
        fields.forEach((f) => {
          if (req.body[f] !== undefined) {
            values.push(req.body[f]);
            setParts.push(`${f} = $${values.length}`);
          }
        });
        values.push(req.params.id);
        let whereClause = `WHERE id = $${values.length}`;
        if (req.user.role !== 'PLATFORM_ADMIN') {
          values.push(req.user.society_id);
          whereClause += ` AND society_id = $${values.length}`;
        }
        const setClause = setParts.length ? `${setParts.join(', ')}, updated_at = NOW()` : 'updated_at = NOW()';
        const result = await pool.query(`UPDATE platform.users SET ${setClause} ${whereClause}`, values);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Member not found or unauthorized' });
        await logAudit(req, 'MEMBER_UPDATED', 'USER', req.params.id, null, req.body);
        const r = await pool.query('SELECT * FROM platform.users WHERE id = $1 LIMIT 1', [req.params.id]);
        return res.json({ member: safeUser(r.rows[0]) });
      })().catch(() => res.status(500).json({ error: 'Failed to update member' }));
    }
    const db = getDb();
    const existingMember = db.get('users').find({ id: req.params.id }).value();
    if (!existingMember) return res.status(404).json({ error: 'Member not found' });
    if (req.user.role !== 'PLATFORM_ADMIN' && existingMember.society_id !== req.user.society_id) {
      return res.status(403).json({ error: 'Cross-tenant access denied' });
    }
    if (req.body.email !== undefined) {
      const emailTrimmed = String(req.body.email).trim().toLowerCase();
      if (!emailTrimmed) return res.status(400).json({ error: 'Valid email required' });
      const dup = db.get('users').find(u => u.id !== req.params.id && String(u.email || '').toLowerCase() === emailTrimmed).value();
      if (dup) return res.status(409).json({ error: 'Email already registered to another member' });
      req.body.email = emailTrimmed;
    }
    const updates = {};
    ['email', 'first_name', 'last_name', 'phone', 'role', 'flat_number', 'wing', 'resident_type', 'owner_id', 'owner_name', 'owner_phone', 'owner_email'].forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
    updates.updated_at = new Date().toISOString();
    db.get('users').find({ id: req.params.id }).assign(updates).write();
    const member = db.get('users').find({ id: req.params.id }).value();
    logAudit(req, 'MEMBER_UPDATED', 'USER', req.params.id, null, updates);
    res.json({ member: safeUser(member) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update member' });
  }
};

exports.deactivate = (req, res) => {
  try {
    if (isPostgresEnabled) {
      return (async () => {
        let query = 'UPDATE platform.users SET is_active = 0, updated_at = NOW() WHERE id = $1';
        let params = [req.params.id];
        if (req.user.role !== 'PLATFORM_ADMIN') {
          query += ' AND society_id = $2';
          params.push(req.user.society_id);
        }
        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Member not found or unauthorized' });
        await logAudit(req, 'MEMBER_DEACTIVATED', 'USER', req.params.id, null, { is_active: 0 });
        return res.json({ message: 'Member deactivated successfully' });
      })().catch(() => res.status(500).json({ error: 'Failed to deactivate member' }));
    }
    const db = getDb();
    const existing = db.get('users').find({ id: req.params.id }).value();
    if (!existing) return res.status(404).json({ error: 'Member not found' });
    if (req.user.role !== 'PLATFORM_ADMIN' && existing.society_id !== req.user.society_id) {
      return res.status(403).json({ error: 'Cross-tenant access denied' });
    }
    db.get('users').find({ id: req.params.id }).assign({ is_active: 0, updated_at: new Date().toISOString() }).write();
    logAudit(req, 'MEMBER_DEACTIVATED', 'USER', req.params.id, null, { is_active: 0 });
    res.json({ message: 'Member deactivated successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to deactivate member' });
  }
};

exports.reactivate = (req, res) => {
  try {
    if (isPostgresEnabled) {
      return (async () => {
        let query = 'UPDATE platform.users SET is_active = 1, updated_at = NOW() WHERE id = $1';
        let params = [req.params.id];
        if (req.user.role !== 'PLATFORM_ADMIN') {
          query += ' AND society_id = $2';
          params.push(req.user.society_id);
        }
        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Member not found or unauthorized' });
        await logAudit(req, 'MEMBER_REACTIVATED', 'USER', req.params.id, null, { is_active: 1 });
        return res.json({ message: 'Member reactivated successfully' });
      })().catch(() => res.status(500).json({ error: 'Failed to reactivate member' }));
    }
    const db = getDb();
    const existing = db.get('users').find({ id: req.params.id }).value();
    if (!existing) return res.status(404).json({ error: 'Member not found' });
    if (req.user.role !== 'PLATFORM_ADMIN' && existing.society_id !== req.user.society_id) {
      return res.status(403).json({ error: 'Cross-tenant access denied' });
    }
    db.get('users').find({ id: req.params.id }).assign({ is_active: 1, updated_at: new Date().toISOString() }).write();
    logAudit(req, 'MEMBER_REACTIVATED', 'USER', req.params.id, null, { is_active: 1 });
    res.json({ message: 'Member reactivated successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to reactivate member' });
  }
};

exports.permanentDelete = (req, res) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }
    if (isPostgresEnabled) {
      return (async () => {
        let query = 'DELETE FROM platform.users WHERE id = $1';
        const params = [req.params.id];
        if (req.user.role !== 'PLATFORM_ADMIN') {
          query += ' AND society_id = $2';
          params.push(req.user.society_id);
        }
        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Member not found or unauthorized' });
        await logAudit(req, 'MEMBER_DELETED', 'USER', req.params.id, null, { deleted: true });
        return res.json({ message: 'Member deleted permanently' });
      })().catch((err) => {
        console.error('Permanent delete member error:', err);
        return res.status(500).json({ error: 'Failed to delete member' });
      });
    }
    const db = getDb();
    const existing = db.get('users').find({ id: req.params.id }).value();
    if (!existing) return res.status(404).json({ error: 'Member not found' });
    if (req.user.role !== 'PLATFORM_ADMIN' && existing.society_id !== req.user.society_id) {
      return res.status(403).json({ error: 'Cross-tenant access denied' });
    }
    db.get('users').remove({ id: req.params.id }).write();
    logAudit(req, 'MEMBER_DELETED', 'USER', req.params.id, null, { deleted: true });
    res.json({ message: 'Member deleted permanently' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete member' });
  }
};

exports.transferOwnership = (req, res) => {
  try {
    res.json({ message: 'Ownership transfer initiated', status: 'PENDING_REVIEW' });
  } catch (error) {
    res.status(500).json({ error: 'Transfer failed' });
  }
};

const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { withTenant, isPostgresEnabled, pool } = require('../config/postgres');
const { logAudit } = require('./audit.controller');
const { syncBillingToAccounting } = require('./accounting.controller');
const {
  round2,
  countPeriodDays,
  calculateEligibleVacantDays,
  calculateChargeHeadConcession,
} = require('../services/vacancyBilling.service');

const MANAGEMENT_ROLES = ['ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'PLATFORM_ADMIN'];
const BILLING_ROLES = ['ADMIN', 'TREASURER', 'MAKER', 'CHECKER', 'PLATFORM_ADMIN'];
const APPROVER_ROLES = ['ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'PLATFORM_ADMIN'];

const ensureVacancyTables = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS vacancy_policies (
      id TEXT PRIMARY KEY,
      society_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      effective_from DATE DEFAULT CURRENT_DATE,
      effective_to DATE,
      concession_percentage NUMERIC(5,2) DEFAULT 50.00,
      calculation_method TEXT DEFAULT 'PRO_RATA',
      minimum_vacancy_days INTEGER DEFAULT 15,
      approval_mode TEXT DEFAULT 'MANDATORY',
      allow_retrospective BOOLEAN DEFAULT FALSE,
      retrospective_cutoff_days INTEGER DEFAULT 0,
      return_grace_days INTEGER DEFAULT 3,
      return_reminder_days INTEGER DEFAULT 3,
      segregation_of_duties BOOLEAN DEFAULT TRUE,
      eligible_charge_head_ids JSONB DEFAULT '[]'::jsonb,
      rounding_rule TEXT DEFAULT 'HALF_UP',
      is_active BOOLEAN DEFAULT TRUE,
      created_by TEXT,
      approved_by TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS vacancy_requests (
      id TEXT PRIMARY KEY,
      society_id TEXT NOT NULL,
      unit_id TEXT NOT NULL,
      wing TEXT,
      flat_number TEXT,
      owner_user_id TEXT NOT NULL,
      submitted_by_user_id TEXT NOT NULL,
      request_number TEXT NOT NULL,
      declared_start_date DATE NOT NULL,
      expected_end_date DATE NOT NULL,
      approved_start_date DATE,
      approved_end_date DATE,
      actual_return_date DATE,
      reason_code TEXT DEFAULT 'TRAVEL',
      is_entire_unit_vacant BOOLEAN DEFAULT FALSE,
      other_occupant_remains BOOLEAN DEFAULT FALSE,
      declaration_accepted BOOLEAN DEFAULT FALSE,
      declaration_text TEXT,
      remarks TEXT,
      supporting_doc_url TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
      policy_version_id TEXT,
      extension_requested_end_date DATE,
      extension_reason TEXT,
      tenant_flag BOOLEAN DEFAULT FALSE,
      submitted_at TIMESTAMPTZ DEFAULT NOW(),
      closed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_vacancy_req_number
      ON vacancy_requests (society_id, request_number);
    CREATE INDEX IF NOT EXISTS idx_vacancy_unit_status
      ON vacancy_requests (society_id, unit_id, status);

    CREATE TABLE IF NOT EXISTS vacancy_decisions (
      id TEXT PRIMARY KEY,
      society_id TEXT NOT NULL,
      vacancy_request_id TEXT NOT NULL,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      actor_name TEXT,
      reason TEXT,
      evidence_reference TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS vacancy_billing_adjustments (
      id TEXT PRIMARY KEY,
      society_id TEXT NOT NULL,
      unit_id TEXT NOT NULL,
      vacancy_request_id TEXT,
      invoice_id TEXT,
      billing_period TEXT,
      billing_period_start DATE,
      billing_period_end DATE,
      charge_head_id TEXT,
      charge_head_name TEXT,
      original_amount NUMERIC(12,2) NOT NULL,
      eligible_days INTEGER NOT NULL,
      period_days INTEGER NOT NULL,
      concession_percentage NUMERIC(5,2) NOT NULL,
      concession_amount NUMERIC(12,2) NOT NULL,
      net_amount NUMERIC(12,2) NOT NULL,
      policy_version_id TEXT,
      calculation_snapshot JSONB,
      billing_run_id TEXT,
      status TEXT DEFAULT 'POSTED',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vacancy_adj_idempotent
      ON vacancy_billing_adjustments (invoice_id, charge_head_id, vacancy_request_id)
      WHERE invoice_id IS NOT NULL;
  `).catch(() => {});

  // Extend billing_heads & bills for vacancy concessions
  await client.query(`ALTER TABLE billing_heads ADD COLUMN IF NOT EXISTS vacancy_concession_eligible BOOLEAN DEFAULT FALSE`).catch(() => {});
  await client.query(`ALTER TABLE billing_heads ADD COLUMN IF NOT EXISTS concession_percentage NUMERIC(5,2)`).catch(() => {});
  await client.query(`ALTER TABLE billing_heads ADD COLUMN IF NOT EXISTS calculation_method TEXT DEFAULT 'INHERIT'`).catch(() => {});
  await client.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS vacancy_request_id TEXT`).catch(() => {});
  await client.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS vacancy_concession_amount NUMERIC(12,2) DEFAULT 0`).catch(() => {});
  await client.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12,2)`).catch(() => {});
  await client.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS vacancy_summary JSONB`).catch(() => {});
  await client.query(`ALTER TABLE vacancy_requests ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ`).catch(() => {});
  await client.query(`ALTER TABLE vacancy_requests ADD COLUMN IF NOT EXISTS overdue_alert_sent_at TIMESTAMPTZ`).catch(() => {});
};

const ensureDefaultPolicy = async (client, societyId, actorId = 'system') => {
  const existing = await client.query(
    'SELECT * FROM vacancy_policies WHERE society_id = $1 AND is_active = TRUE ORDER BY version DESC LIMIT 1',
    [societyId]
  );
  if (existing.rows[0]) return existing.rows[0];

  const id = uuidv4();
  const inserted = await client.query(
    `INSERT INTO vacancy_policies (
      id, society_id, version, effective_from, concession_percentage, calculation_method,
      minimum_vacancy_days, approval_mode, allow_retrospective, retrospective_cutoff_days,
      return_grace_days, return_reminder_days, segregation_of_duties, eligible_charge_head_ids,
      rounding_rule, is_active, created_by, approved_by
    ) VALUES ($1,$2,1,CURRENT_DATE,50.00,'PRO_RATA',15,'MANDATORY',FALSE,0,3,3,TRUE,'[]'::jsonb,'HALF_UP',TRUE,$3,$3)
    RETURNING *`,
    [id, societyId, actorId]
  );
  return inserted.rows[0];
};

const refreshVacancyStates = async (client, societyId, policy) => {
  const graceDays = Number(policy?.return_grace_days ?? 3);
  await client.query(
    `UPDATE vacancy_requests
     SET status = 'VACANT_ACTIVE', updated_at = NOW()
     WHERE society_id = $1 AND status = 'APPROVED_SCHEDULED'
       AND approved_start_date <= CURRENT_DATE AND approved_end_date >= CURRENT_DATE`,
    [societyId]
  ).catch(() => {});

  await client.query(
    `UPDATE vacancy_requests
     SET status = 'EXPIRED_UNCONFIRMED', updated_at = NOW()
     WHERE society_id = $1 AND status = 'VACANT_ACTIVE'
       AND actual_return_date IS NULL
       AND approved_end_date < (CURRENT_DATE - ($2::int * INTERVAL '1 day'))`,
    [societyId, graceDays]
  ).catch(() => {});
};

const logDecision = async (client, { societyId, requestId, action, fromStatus, toStatus, actor, reason, evidence }) => {
  await client.query(
    `INSERT INTO vacancy_decisions (
      id, society_id, vacancy_request_id, action, from_status, to_status,
      actor_user_id, actor_name, reason, evidence_reference
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      uuidv4(),
      societyId,
      requestId,
      action,
      fromStatus || null,
      toStatus,
      actor.id,
      `${actor.first_name || ''} ${actor.last_name || ''}`.trim() || actor.email || 'User',
      reason || null,
      evidence || null,
    ]
  );
};

// GET /api/vacancy/me/units
exports.getMyUnits = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.json({ units: [] });
    }
    return await withTenant(req.user.society_id, async (client) => {
      const isMgmt = MANAGEMENT_ROLES.includes(req.user.role);
      const r = isMgmt
        ? await client.query(
            `SELECT f.id, f.flat_number, f.area_sqft, w.name AS wing_name,
                    u.id AS owner_id, u.first_name, u.last_name, u.email, u.resident_type
             FROM platform.flats f
             LEFT JOIN platform.wings w ON w.id = f.wing_id
             LEFT JOIN platform.users u ON u.society_id = f.society_id AND u.flat_number = f.flat_number AND u.is_active = 1
             WHERE f.society_id = $1
             ORDER BY w.name ASC, f.flat_number ASC`,
            [req.user.society_id]
          )
        : await client.query(
            `SELECT f.id, f.flat_number, f.area_sqft, w.name AS wing_name,
                    $2::text AS owner_id, $3::text AS resident_type
             FROM platform.flats f
             LEFT JOIN platform.wings w ON w.id = f.wing_id
             WHERE f.society_id = $1 AND (LOWER(f.flat_number) = LOWER($4) OR f.id = $5)
             ORDER BY f.flat_number ASC`,
            [req.user.society_id, req.user.id, req.user.resident_type || 'OWNER', req.user.flat_number || '', req.user.flat_id || '']
          );

      const units = [...r.rows];
      const seenFlats = new Set(units.map((u) => String(u.flat_number || '').toLowerCase()));

      // Fallback: include flats registered directly on member accounts if not yet in platform.flats
      const userFlatsR = isMgmt
        ? await client.query(
            `SELECT DISTINCT ON (LOWER(flat_number))
                    id AS owner_id, flat_number, wing AS wing_name, first_name, last_name, email, resident_type
             FROM platform.users
             WHERE society_id = $1 AND flat_number IS NOT NULL AND TRIM(flat_number) <> '' AND is_active = 1
             ORDER BY LOWER(flat_number), CASE WHEN UPPER(COALESCE(resident_type,'OWNER')) = 'OWNER' THEN 0 ELSE 1 END`,
            [req.user.society_id]
          )
        : await client.query(
            `SELECT id AS owner_id, flat_number, wing AS wing_name, first_name, last_name, email, resident_type
             FROM platform.users
             WHERE id = $1 AND flat_number IS NOT NULL AND TRIM(flat_number) <> ''`,
            [req.user.id]
          );

      for (const uf of userFlatsR.rows) {
        const key = String(uf.flat_number || '').trim().toLowerCase();
        if (key && !seenFlats.has(key)) {
          seenFlats.add(key);
          units.push({
            id: `user_flat:${uf.flat_number}`,
            flat_number: uf.flat_number,
            wing_name: uf.wing_name || '',
            area_sqft: null,
            owner_id: uf.owner_id,
            first_name: uf.first_name,
            last_name: uf.last_name,
            email: uf.email,
            resident_type: uf.resident_type || 'OWNER',
          });
        }
      }

      return res.json({ units });
    });
  } catch (err) {
    console.error('getMyUnits error:', err);
    return res.status(500).json({ error: 'Failed to load units' });
  }
};

// GET /api/vacancy/policy
exports.getPolicy = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) return res.json({ policy: null, versions: [] });
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const active = await ensureDefaultPolicy(client, req.user.society_id, req.user.id);
      const versions = await client.query(
        'SELECT * FROM vacancy_policies WHERE society_id = $1 ORDER BY version DESC LIMIT 20',
        [req.user.society_id]
      );
      const heads = await client.query(
        'SELECT id, name, default_amount, head_type, frequency, vacancy_concession_eligible, concession_percentage, calculation_method FROM billing_heads WHERE is_active = TRUE ORDER BY name ASC'
      ).catch(() => ({ rows: [] }));
      return res.json({ policy: active, versions: versions.rows, billing_heads: heads.rows });
    });
  } catch (err) {
    console.error('getPolicy error:', err);
    return res.status(500).json({ error: 'Failed to fetch vacancy policy' });
  }
};

// POST /api/vacancy/policy (Create immutable new version)
exports.createPolicyVersion = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) return res.status(400).json({ error: 'Society context required' });
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const current = await ensureDefaultPolicy(client, req.user.society_id, req.user.id);
      const nextVersion = Number(current?.version || 0) + 1;

      const {
        concession_percentage = 50,
        calculation_method = 'PRO_RATA',
        minimum_vacancy_days = 15,
        approval_mode = 'MANDATORY',
        allow_retrospective = false,
        retrospective_cutoff_days = 0,
        return_grace_days = 3,
        return_reminder_days = 3,
        segregation_of_duties = true,
        eligible_charge_head_ids = [],
      } = req.body;

      await client.query('UPDATE vacancy_policies SET is_active = FALSE WHERE society_id = $1', [req.user.society_id]);

      const id = uuidv4();
      const inserted = await client.query(
        `INSERT INTO vacancy_policies (
          id, society_id, version, effective_from, concession_percentage, calculation_method,
          minimum_vacancy_days, approval_mode, allow_retrospective, retrospective_cutoff_days,
          return_grace_days, return_reminder_days, segregation_of_duties, eligible_charge_head_ids,
          rounding_rule, is_active, created_by, approved_by
        ) VALUES ($1,$2,$3,CURRENT_DATE,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'HALF_UP',TRUE,$14,$14)
        RETURNING *`,
        [
          id,
          req.user.society_id,
          nextVersion,
          Math.max(0, Math.min(100, Number(concession_percentage))),
          ['PRO_RATA', 'FULL_MONTH'].includes(String(calculation_method).toUpperCase())
            ? String(calculation_method).toUpperCase()
            : 'PRO_RATA',
          Math.max(1, parseInt(minimum_vacancy_days, 10) || 15),
          ['MANDATORY', 'AUTOMATIC'].includes(String(approval_mode).toUpperCase())
            ? String(approval_mode).toUpperCase()
            : 'MANDATORY',
          Boolean(allow_retrospective),
          Math.max(0, parseInt(retrospective_cutoff_days, 10) || 0),
          Math.max(0, parseInt(return_grace_days, 10) || 3),
          Math.max(1, parseInt(return_reminder_days, 10) || 3),
          Boolean(segregation_of_duties),
          JSON.stringify(Array.isArray(eligible_charge_head_ids) ? eligible_charge_head_ids : []),
          req.user.id,
        ]
      );

      await logAudit(req, 'VACANCY_POLICY_CREATED', 'VACANCY_POLICY', id, null, { version: nextVersion });
      return res.status(201).json({ policy: inserted.rows[0], message: `Policy v${nextVersion} activated` });
    });
  } catch (err) {
    console.error('createPolicyVersion error:', err);
    return res.status(500).json({ error: 'Failed to create policy version' });
  }
};

// PUT /api/vacancy/billing-heads/:id (Configure charge head eligibility)
exports.updateBillingHeadVacancyConfig = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const { vacancy_concession_eligible, concession_percentage, calculation_method } = req.body;
      const r = await client.query(
        `UPDATE billing_heads
         SET vacancy_concession_eligible = COALESCE($1, vacancy_concession_eligible),
             concession_percentage = $2,
             calculation_method = COALESCE($3, calculation_method)
         WHERE id = $4
         RETURNING *`,
        [
          vacancy_concession_eligible !== undefined ? Boolean(vacancy_concession_eligible) : null,
          concession_percentage !== undefined && concession_percentage !== '' && concession_percentage !== null
            ? Number(concession_percentage)
            : null,
          calculation_method || 'INHERIT',
          req.params.id,
        ]
      );
      if (!r.rows[0]) return res.status(404).json({ error: 'Billing head not found' });
      return res.json({ head: r.rows[0] });
    });
  } catch (err) {
    console.error('updateBillingHeadVacancyConfig error:', err);
    return res.status(500).json({ error: 'Failed to update billing head' });
  }
};

// POST /api/vacancy/requests
exports.submitRequest = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) return res.status(400).json({ error: 'Society context required' });

    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const policy = await ensureDefaultPolicy(client, req.user.society_id, req.user.id);

      const {
        unit_id,
        declared_start_date,
        expected_end_date,
        reason_code = 'TRAVEL',
        is_entire_unit_vacant,
        other_occupant_remains,
        declaration_accepted,
        remarks,
        supporting_doc_url,
      } = req.body;

      if (!unit_id || !declared_start_date || !expected_end_date) {
        return res.status(400).json({ error: 'unit_id, declared_start_date, and expected_end_date are required' });
      }
      if (!declaration_accepted) {
        return res.status(400).json({ error: 'You must accept the vacancy declaration before submitting' });
      }
      if (!is_entire_unit_vacant) {
        return res.status(400).json({ error: 'Entire unit must be unoccupied to qualify for vacancy concession' });
      }
      if (other_occupant_remains) {
        return res.status(400).json({
          error: 'Unit is not eligible for vacancy concession while a tenant or other occupant remains',
          code: 'OCCUPANT_REMAINS',
        });
      }

      const periodDays = countPeriodDays(declared_start_date, expected_end_date);
      if (periodDays <= 0) {
        return res.status(400).json({ error: 'Expected return date must be on or after the vacancy start date' });
      }
      if (periodDays < Number(policy.minimum_vacancy_days || 15)) {
        return res.status(400).json({
          error: `Minimum vacancy duration under society policy is ${policy.minimum_vacancy_days} consecutive days (selected: ${periodDays} days)`,
        });
      }

      // Retrospective check
      if (!policy.allow_retrospective) {
        const todayStr = new Date().toISOString().split('T')[0];
        if (declared_start_date < todayStr) {
          return res.status(400).json({
            error: 'Retrospective vacancy declarations (past start date) are not permitted under current policy',
          });
        }
      }

      // Verify unit belongs to society & user is authorised
      let flat = null;
      if (String(unit_id).startsWith('user_flat:')) {
        const flatNum = String(unit_id).slice('user_flat:'.length).trim();
        const fR = await client.query(
          `SELECT f.id, f.flat_number, w.name AS wing_name
           FROM platform.flats f
           LEFT JOIN platform.wings w ON w.id = f.wing_id
           WHERE LOWER(f.flat_number) = LOWER($1) AND f.society_id = $2 LIMIT 1`,
          [flatNum, req.user.society_id]
        );
        flat = fR.rows[0] || null;
        if (!flat) {
          const uR = await client.query(
            `SELECT flat_number, wing AS wing_name FROM platform.users
             WHERE society_id = $1 AND LOWER(flat_number) = LOWER($2) AND is_active = 1 LIMIT 1`,
            [req.user.society_id, flatNum]
          );
          if (uR.rows[0]) {
            flat = { id: unit_id, flat_number: uR.rows[0].flat_number, wing_name: uR.rows[0].wing_name || null };
          }
        }
      } else {
        const flatR = await client.query(
          `SELECT f.id, f.flat_number, w.name AS wing_name
           FROM platform.flats f
           LEFT JOIN platform.wings w ON w.id = f.wing_id
           WHERE f.id = $1 AND f.society_id = $2 LIMIT 1`,
          [unit_id, req.user.society_id]
        );
        flat = flatR.rows[0] || null;
      }
      if (!flat) {
        return res.status(404).json({ error: 'Flat/unit not found in your society' });
      }

      const isMgmt = MANAGEMENT_ROLES.includes(req.user.role);
      if (!isMgmt) {
        if (String(req.user.resident_type || 'OWNER').toUpperCase() === 'TENANT') {
          return res.status(403).json({ error: 'Only flat owners or authorised management can submit vacancy declarations' });
        }
        if (req.user.flat_number && req.user.flat_number !== flat.flat_number) {
          return res.status(403).json({ error: 'You can only submit vacancy requests for your own flat' });
        }
      }

      // Check active tenant in platform.users for this flat
      const tenantR = await client.query(
        `SELECT id, first_name, last_name FROM platform.users
         WHERE society_id = $1 AND flat_number = $2 AND is_active = 1
           AND UPPER(COALESCE(resident_type, 'OWNER')) = 'TENANT'
         LIMIT 1`,
        [req.user.society_id, flat.flat_number]
      );
      const activeTenant = tenantR.rows[0] || null;
      if (activeTenant && !isMgmt) {
        return res.status(409).json({
          error: `Cannot grant vacancy concession: active tenant (${activeTenant.first_name} ${activeTenant.last_name}) is recorded in flat ${flat.flat_number}`,
          code: 'ACTIVE_TENANT_RECORDED',
        });
      }

      // Check overlapping pending or approved requests
      const overlapR = await client.query(
        `SELECT request_number, status FROM vacancy_requests
         WHERE society_id = $1 AND unit_id = $2
           AND status IN ('SUBMITTED','PENDING_APPROVAL','NEEDS_INFORMATION','APPROVED_SCHEDULED','VACANT_ACTIVE','EXTENSION_PENDING')
           AND COALESCE(approved_start_date, declared_start_date) <= $4::date
           AND COALESCE(approved_end_date, expected_end_date) >= $3::date
         LIMIT 1`,
        [req.user.society_id, unit_id, declared_start_date, expected_end_date]
      );
      if (overlapR.rows[0]) {
        return res.status(409).json({
          error: `Overlapping vacancy request ${overlapR.rows[0].request_number} (${overlapR.rows[0].status}) already exists for this unit`,
        });
      }

      const id = uuidv4();
      const ym = new Date().toISOString().slice(0, 7).replace('-', '');
      const requestNumber = `VAC-${ym}-${Math.floor(1000 + Math.random() * 9000)}`;
      const isAuto = policy.approval_mode === 'AUTOMATIC' && !activeTenant;
      const initialStatus = isAuto ? 'APPROVED_SCHEDULED' : 'PENDING_APPROVAL';
      const declText = 'I hereby declare that the entire residential unit is unoccupied, no tenant or other occupant resides therein, and I will notify management immediately upon return.';

      const inserted = await client.query(
        `INSERT INTO vacancy_requests (
          id, society_id, unit_id, wing, flat_number, owner_user_id, submitted_by_user_id,
          request_number, declared_start_date, expected_end_date,
          approved_start_date, approved_end_date,
          reason_code, is_entire_unit_vacant, other_occupant_remains, declaration_accepted,
          declaration_text, remarks, supporting_doc_url, status, policy_version_id, tenant_flag
        ) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,TRUE,FALSE,TRUE,$13,$14,$15,$16,$17,$18)
        RETURNING *`,
        [
          id,
          req.user.society_id,
          unit_id,
          flat.wing_name || null,
          flat.flat_number,
          req.user.id,
          requestNumber,
          declared_start_date,
          expected_end_date,
          isAuto ? declared_start_date : null,
          isAuto ? expected_end_date : null,
          String(reason_code || 'TRAVEL').toUpperCase(),
          declText,
          remarks || null,
          supporting_doc_url || null,
          initialStatus,
          policy.id,
          Boolean(activeTenant),
        ]
      );

      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: id,
        action: isAuto ? 'AUTO_APPROVED' : 'SUBMITTED',
        fromStatus: 'DRAFT',
        toStatus: initialStatus,
        actor: req.user,
        reason: remarks || 'Owner declaration submitted',
      });

      await logAudit(req, 'VACANCY_REQUEST_SUBMITTED', 'VACANCY_REQUEST', id, null, {
        request_number: requestNumber,
        flat_number: flat.flat_number,
        status: initialStatus,
      });

      return res.status(201).json({
        request: inserted.rows[0],
        message: isAuto
          ? `Vacancy request ${requestNumber} automatically approved`
          : `Vacancy request ${requestNumber} submitted for committee approval`,
      });
    });
  } catch (err) {
    console.error('submitRequest error:', err);
    return res.status(500).json({ error: 'Failed to submit vacancy request' });
  }
};

// GET /api/vacancy/requests
exports.listRequests = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) return res.json({ requests: [] });
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const policy = await ensureDefaultPolicy(client, req.user.society_id, req.user.id);
      await refreshVacancyStates(client, req.user.society_id, policy);

      const isMgmt = MANAGEMENT_ROLES.includes(req.user.role) || BILLING_ROLES.includes(req.user.role);
      const params = [req.user.society_id];
      let where = 'WHERE vr.society_id = $1';

      if (!isMgmt) {
        params.push(req.user.id);
        where += ` AND (vr.owner_user_id = $${params.length} OR vr.submitted_by_user_id = $${params.length}`;
        if (req.user.flat_number) {
          params.push(req.user.flat_number);
          where += ` OR vr.flat_number = $${params.length}`;
        }
        where += ')';
      }
      if (req.query.status && req.query.status !== 'ALL') {
        params.push(req.query.status);
        where += ` AND vr.status = $${params.length}`;
      }
      if (req.query.wing) {
        params.push(req.query.wing);
        where += ` AND vr.wing = $${params.length}`;
      }

      const r = await client.query(
        `SELECT vr.*,
                u.first_name AS owner_first_name, u.last_name AS owner_last_name, u.email AS owner_email
         FROM vacancy_requests vr
         LEFT JOIN platform.users u ON u.id = vr.owner_user_id
         ${where}
         ORDER BY vr.created_at DESC LIMIT 500`,
        params
      );
      return res.json({ requests: r.rows });
    });
  } catch (err) {
    console.error('listRequests error:', err);
    return res.status(500).json({ error: 'Failed to load vacancy requests' });
  }
};

// GET /api/vacancy/requests/:id
exports.getRequestById = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query(
        `SELECT vr.*, u.first_name AS owner_first_name, u.last_name AS owner_last_name
         FROM vacancy_requests vr
         LEFT JOIN platform.users u ON u.id = vr.owner_user_id
         WHERE vr.id = $1 AND vr.society_id = $2 LIMIT 1`,
        [req.params.id, req.user.society_id]
      );
      const request = r.rows[0];
      if (!request) return res.status(404).json({ error: 'Vacancy request not found' });

      const isMgmt = MANAGEMENT_ROLES.includes(req.user.role) || BILLING_ROLES.includes(req.user.role);
      if (!isMgmt && request.owner_user_id !== req.user.id && request.flat_number !== req.user.flat_number) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const decR = await client.query(
        'SELECT * FROM vacancy_decisions WHERE vacancy_request_id = $1 ORDER BY created_at ASC',
        [request.id]
      );
      const adjR = await client.query(
        'SELECT * FROM vacancy_billing_adjustments WHERE vacancy_request_id = $1 ORDER BY created_at DESC',
        [request.id]
      );

      return res.json({ request, decisions: decR.rows, adjustments: adjR.rows });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load request details' });
  }
};

// POST /api/vacancy/requests/:id/approve
exports.approveRequest = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const policy = await ensureDefaultPolicy(client, req.user.society_id, req.user.id);
      const r = await client.query(
        'SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1',
        [req.params.id, req.user.society_id]
      );
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Vacancy request not found' });

      if (policy.segregation_of_duties && vr.submitted_by_user_id === req.user.id && req.user.role !== 'PLATFORM_ADMIN') {
        return res.status(403).json({ error: 'Segregation of duties: you cannot approve your own vacancy request' });
      }
      if (!['PENDING_APPROVAL', 'SUBMITTED', 'NEEDS_INFORMATION'].includes(vr.status)) {
        return res.status(400).json({ error: `Cannot approve request in status ${vr.status}` });
      }

      const appStart = req.body.approved_start_date || vr.declared_start_date;
      const appEnd = req.body.approved_end_date || vr.expected_end_date;
      const todayStr = new Date().toISOString().split('T')[0];
      const nextStatus = String(appStart).slice(0, 10) <= todayStr ? 'VACANT_ACTIVE' : 'APPROVED_SCHEDULED';

      const upd = await client.query(
        `UPDATE vacancy_requests
         SET approved_start_date = $1, approved_end_date = $2, status = $3, updated_at = NOW()
         WHERE id = $4 RETURNING *`,
        [appStart, appEnd, nextStatus, vr.id]
      );

      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'APPROVED',
        fromStatus: vr.status,
        toStatus: nextStatus,
        actor: req.user,
        reason: req.body.reason || 'Approved by management',
      });
      await logAudit(req, 'VACANCY_APPROVED', 'VACANCY_REQUEST', vr.id, vr.status, { status: nextStatus });

      return res.json({ request: upd.rows[0], message: `Request ${vr.request_number} approved (${nextStatus})` });
    });
  } catch (err) {
    console.error('approveRequest error:', err);
    return res.status(500).json({ error: 'Failed to approve request' });
  }
};

// POST /api/vacancy/requests/:id/reject
exports.rejectRequest = async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Rejection reason is mandatory' });
    }
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query('SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1', [req.params.id, req.user.society_id]);
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Request not found' });

      const upd = await client.query(
        `UPDATE vacancy_requests SET status = 'REJECTED', closed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`,
        [vr.id]
      );
      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'REJECTED',
        fromStatus: vr.status,
        toStatus: 'REJECTED',
        actor: req.user,
        reason: String(reason).trim(),
      });
      await logAudit(req, 'VACANCY_REJECTED', 'VACANCY_REQUEST', vr.id, vr.status, { reason });
      return res.json({ request: upd.rows[0], message: 'Vacancy request rejected' });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to reject request' });
  }
};

// POST /api/vacancy/requests/:id/need-info
exports.requestNeedInfo = async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Clarification message is required' });
    }
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query('SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1', [req.params.id, req.user.society_id]);
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Request not found' });

      const upd = await client.query(
        `UPDATE vacancy_requests SET status = 'NEEDS_INFORMATION', updated_at = NOW() WHERE id = $1 RETURNING *`,
        [vr.id]
      );
      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'NEEDS_INFORMATION',
        fromStatus: vr.status,
        toStatus: 'NEEDS_INFORMATION',
        actor: req.user,
        reason: String(reason).trim(),
      });
      return res.json({ request: upd.rows[0], message: 'Clarification requested from owner' });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to request information' });
  }
};

// PATCH /api/vacancy/requests/:id
exports.amendRequest = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query('SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1', [req.params.id, req.user.society_id]);
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Request not found' });
      if (!['NEEDS_INFORMATION', 'PENDING_APPROVAL', 'SUBMITTED'].includes(vr.status)) {
        return res.status(400).json({ error: 'Only pending or clarification requests can be amended' });
      }

      const start = req.body.declared_start_date || vr.declared_start_date;
      const end = req.body.expected_end_date || vr.expected_end_date;
      if (countPeriodDays(start, end) <= 0) {
        return res.status(400).json({ error: 'Expected return date must be on or after start date' });
      }

      const upd = await client.query(
        `UPDATE vacancy_requests
         SET declared_start_date = $1, expected_end_date = $2, remarks = COALESCE($3, remarks),
             supporting_doc_url = COALESCE($4, supporting_doc_url), status = 'PENDING_APPROVAL', updated_at = NOW()
         WHERE id = $5 RETURNING *`,
        [start, end, req.body.remarks || null, req.body.supporting_doc_url || null, vr.id]
      );
      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'AMENDED_RESUBMITTED',
        fromStatus: vr.status,
        toStatus: 'PENDING_APPROVAL',
        actor: req.user,
        reason: req.body.remarks || 'Amended by submitter',
      });
      return res.json({ request: upd.rows[0] });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to amend request' });
  }
};

// POST /api/vacancy/requests/:id/cancel
exports.cancelRequest = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query('SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1', [req.params.id, req.user.society_id]);
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Request not found' });
      if (!['SUBMITTED', 'PENDING_APPROVAL', 'NEEDS_INFORMATION', 'APPROVED_SCHEDULED'].includes(vr.status)) {
        return res.status(400).json({ error: `Cannot cancel request in status ${vr.status}` });
      }

      const upd = await client.query(
        `UPDATE vacancy_requests SET status = 'CANCELLED', closed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`,
        [vr.id]
      );
      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'CANCELLED',
        fromStatus: vr.status,
        toStatus: 'CANCELLED',
        actor: req.user,
        reason: req.body.reason || 'Cancelled by user',
      });
      return res.json({ request: upd.rows[0], message: 'Vacancy request cancelled' });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to cancel request' });
  }
};

// POST /api/vacancy/requests/:id/extension
exports.handleExtension = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query('SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1', [req.params.id, req.user.society_id]);
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Request not found' });

      const { action = 'REQUEST', new_end_date, reason } = req.body;
      if (action === 'APPROVE' && APPROVER_ROLES.includes(req.user.role)) {
        const finalEnd = new_end_date || vr.extension_requested_end_date;
        if (!finalEnd) return res.status(400).json({ error: 'new_end_date is required' });
        const upd = await client.query(
          `UPDATE vacancy_requests
           SET approved_end_date = $1, extension_requested_end_date = NULL, status = 'VACANT_ACTIVE', updated_at = NOW()
           WHERE id = $2 RETURNING *`,
          [finalEnd, vr.id]
        );
        await logDecision(client, {
          societyId: req.user.society_id,
          requestId: vr.id,
          action: 'EXTENSION_APPROVED',
          fromStatus: vr.status,
          toStatus: 'VACANT_ACTIVE',
          actor: req.user,
          reason: reason || `Extended until ${finalEnd}`,
        });
        return res.json({ request: upd.rows[0], message: 'Extension approved' });
      }

      if (!new_end_date) return res.status(400).json({ error: 'new_end_date is required' });
      const upd = await client.query(
        `UPDATE vacancy_requests
         SET extension_requested_end_date = $1, extension_reason = $2, status = 'EXTENSION_PENDING', updated_at = NOW()
         WHERE id = $3 RETURNING *`,
        [new_end_date, reason || null, vr.id]
      );
      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'EXTENSION_REQUESTED',
        fromStatus: vr.status,
        toStatus: 'EXTENSION_PENDING',
        actor: req.user,
        reason: reason || `Extension requested until ${new_end_date}`,
      });
      return res.json({ request: upd.rows[0], message: 'Extension request submitted for approval' });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to process extension' });
  }
};

// POST /api/vacancy/requests/:id/return
exports.recordReturn = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query('SELECT * FROM vacancy_requests WHERE id = $1 AND society_id = $2 LIMIT 1', [req.params.id, req.user.society_id]);
      const vr = r.rows[0];
      if (!vr) return res.status(404).json({ error: 'Request not found' });

      const returnDate = req.body.actual_return_date || new Date().toISOString().split('T')[0];
      const upd = await client.query(
        `UPDATE vacancy_requests
         SET actual_return_date = $1, status = 'CLOSED', closed_at = NOW(), updated_at = NOW()
         WHERE id = $2 RETURNING *`,
        [returnDate, vr.id]
      );
      await logDecision(client, {
        societyId: req.user.society_id,
        requestId: vr.id,
        action: 'RETURN_CONFIRMED',
        fromStatus: vr.status,
        toStatus: 'CLOSED',
        actor: req.user,
        reason: req.body.reason || `Actual return confirmed: ${returnDate}`,
      });
      await logAudit(req, 'VACANCY_RETURN_CONFIRMED', 'VACANCY_REQUEST', vr.id, vr.status, { actual_return_date: returnDate });
      return res.json({ request: upd.rows[0], message: `Return confirmed (${returnDate}). Vacancy closed.` });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to confirm return' });
  }
};

// GET /api/vacancy/admin/dashboard
exports.getAdminDashboard = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const policy = await ensureDefaultPolicy(client, req.user.society_id, req.user.id);
      await refreshVacancyStates(client, req.user.society_id, policy);

      const [countsR, endingSoonR, adjR] = await Promise.all([
        client.query(`
          SELECT
            COUNT(*) FILTER (WHERE status = 'VACANT_ACTIVE')::int AS vacant_active,
            COUNT(*) FILTER (WHERE status IN ('PENDING_APPROVAL','SUBMITTED','EXTENSION_PENDING'))::int AS pending_approvals,
            COUNT(*) FILTER (WHERE status = 'APPROVED_SCHEDULED')::int AS scheduled,
            COUNT(*) FILTER (WHERE status = 'EXPIRED_UNCONFIRMED')::int AS expired_unconfirmed,
            COUNT(*) FILTER (WHERE status = 'CLOSED')::int AS closed
          FROM vacancy_requests WHERE society_id = $1
        `, [req.user.society_id]),
        client.query(`
          SELECT * FROM vacancy_requests
          WHERE society_id = $1 AND status IN ('VACANT_ACTIVE','APPROVED_SCHEDULED')
            AND COALESCE(approved_end_date, expected_end_date) BETWEEN CURRENT_DATE AND (CURRENT_DATE + INTERVAL '15 days')
          ORDER BY COALESCE(approved_end_date, expected_end_date) ASC LIMIT 20
        `, [req.user.society_id]),
        client.query(`
          SELECT COALESCE(SUM(concession_amount), 0) AS total_concession
          FROM vacancy_billing_adjustments
          WHERE society_id = $1 AND status = 'POSTED'
            AND date_trunc('month', created_at) = date_trunc('month', NOW())
        `, [req.user.society_id]),
      ]);

      return res.json({
        summary: {
          ...(countsR.rows[0] || {}),
          total_concession_this_month: Number(adjR.rows[0]?.total_concession || 0),
        },
        ending_soon: endingSoonR.rows,
      });
    });
  } catch (err) {
    console.error('getAdminDashboard error:', err);
    return res.status(500).json({ error: 'Failed to load vacancy dashboard' });
  }
};

// Helper to compute billing preview rows for a period
const computeVacancyPreview = async (client, societyId, { period_start, period_end }) => {
  await ensureVacancyTables(client);
  const policy = await ensureDefaultPolicy(client, societyId, 'system');
  await refreshVacancyStates(client, societyId, policy);

  const periodDays = countPeriodDays(period_start, period_end);
  if (periodDays <= 0) {
    const err = new Error('period_end must be on or after period_start');
    err.statusCode = 400;
    throw err;
  }

  const [flatsR, headsR, reqsR] = await Promise.all([
    client.query(`
      SELECT f.id, f.flat_number, f.area_sqft, w.name AS wing_name,
             u.id AS member_id, u.first_name, u.last_name, u.resident_type
      FROM platform.flats f
      LEFT JOIN platform.wings w ON w.id = f.wing_id
      LEFT JOIN LATERAL (
        SELECT id, first_name, last_name, resident_type
        FROM platform.users
        WHERE society_id = f.society_id AND flat_number = f.flat_number AND is_active = 1
        ORDER BY CASE WHEN UPPER(COALESCE(resident_type,'OWNER')) = 'OWNER' THEN 0 ELSE 1 END
        LIMIT 1
      ) u ON TRUE
      WHERE f.society_id = $1
      ORDER BY w.name ASC, f.flat_number ASC
    `, [societyId]),
    client.query('SELECT * FROM billing_heads WHERE is_active = TRUE ORDER BY name ASC'),
    client.query(`
      SELECT * FROM vacancy_requests
      WHERE society_id = $1
        AND status IN ('APPROVED_SCHEDULED','VACANT_ACTIVE','EXTENSION_PENDING','CLOSED','PENDING_APPROVAL','EXPIRED_UNCONFIRMED')
        AND COALESCE(approved_start_date, declared_start_date) <= $3::date
        AND COALESCE(approved_end_date, expected_end_date) >= $2::date
    `, [societyId, period_start, period_end]),
  ]);

  const heads = headsR.rows;
  const approvedStatuses = ['APPROVED_SCHEDULED', 'VACANT_ACTIVE', 'EXTENSION_PENDING', 'CLOSED'];

  const rows = flatsR.rows.map((flat) => {
    const unitReqs = reqsR.rows.filter((r) => r.unit_id === flat.id || r.flat_number === flat.flat_number);
    const approvedReqs = unitReqs.filter((r) => approvedStatuses.includes(r.status));
    const pendingReqs = unitReqs.filter((r) => r.status === 'PENDING_APPROVAL');
    const expiredReqs = unitReqs.filter((r) => r.status === 'EXPIRED_UNCONFIRMED');

    const { eligibleDays, hasOverlap, contributingRequests } = calculateEligibleVacantDays(
      approvedReqs,
      period_start,
      period_end
    );

    const exceptions = [];
    if (hasOverlap) exceptions.push('OVERLAPPING_REQUESTS');
    if (pendingReqs.length > 0) exceptions.push('PENDING_APPROVAL');
    if (expiredReqs.length > 0) exceptions.push('EXPIRED_UNCONFIRMED');
    if (!flat.member_id) exceptions.push('MISSING_MEMBER_MAPPING');

    let normalEligibleAmount = 0;
    let nonEligibleAmount = 0;
    let totalConcession = 0;
    const headBreakdown = [];

    for (const head of heads) {
      const amt = Number(head.default_amount || 0);
      if (amt <= 0) continue;
      const calc = calculateChargeHeadConcession({
        originalAmount: amt,
        periodDays,
        eligibleDays: hasOverlap ? 0 : eligibleDays,
        policy,
        chargeHead: head,
      });
      if (calc.eligible) {
        normalEligibleAmount = round2(normalEligibleAmount + calc.originalAmount);
        totalConcession = round2(totalConcession + calc.concessionAmount);
      } else {
        nonEligibleAmount = round2(nonEligibleAmount + calc.originalAmount);
      }
      headBreakdown.push({
        charge_head_id: head.id,
        charge_head_name: head.name,
        ...calc,
      });
    }

    const totalOriginal = round2(normalEligibleAmount + nonEligibleAmount);
    const netAmount = round2(totalOriginal - totalConcession);

    return {
      unit_id: flat.id,
      wing: flat.wing_name || '',
      flat_number: flat.flat_number,
      member_id: flat.member_id,
      member_name: flat.member_id ? `${flat.first_name || ''} ${flat.last_name || ''}`.trim() : 'Unassigned',
      period_days: periodDays,
      eligible_days: hasOverlap ? 0 : eligibleDays,
      concession_percentage: Number(policy.concession_percentage || 50),
      normal_eligible_amount: normalEligibleAmount,
      non_eligible_amount: nonEligibleAmount,
      original_amount: totalOriginal,
      concession_amount: totalConcession,
      net_amount: netAmount,
      request_numbers: contributingRequests.map((x) => x.request_number),
      primary_request_id: contributingRequests[0]?.id || null,
      exceptions,
      head_breakdown: headBreakdown,
    };
  });

  return { policy, periodDays, rows };
};

// POST /api/vacancy/billing/preview
exports.previewVacancyBilling = async (req, res) => {
  try {
    const { period_start, period_end, billing_period } = req.body;
    if (!period_start || !period_end) {
      return res.status(400).json({ error: 'period_start and period_end (YYYY-MM-DD) are required' });
    }
    return await withTenant(req.user.society_id, async (client) => {
      const { policy, periodDays, rows } = await computeVacancyPreview(client, req.user.society_id, {
        period_start,
        period_end,
      });
      return res.json({
        billing_period: billing_period || `${period_start} to ${period_end}`,
        period_start,
        period_end,
        period_days: periodDays,
        policy_version: policy.version,
        policy_id: policy.id,
        rows,
        totals: {
          units_count: rows.length,
          units_with_concession: rows.filter((r) => r.concession_amount > 0).length,
          units_with_exceptions: rows.filter((r) => r.exceptions.length > 0).length,
          total_original: round2(rows.reduce((s, r) => s + r.original_amount, 0)),
          total_concession: round2(rows.reduce((s, r) => s + r.concession_amount, 0)),
          total_net: round2(rows.reduce((s, r) => s + r.net_amount, 0)),
        },
      });
    });
  } catch (err) {
    console.error('previewVacancyBilling error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to preview vacancy billing' });
  }
};

// POST /api/vacancy/billing/commit (Idempotent bill generation with vacancy concessions)
exports.commitVacancyBilling = async (req, res) => {
  try {
    const { period_start, period_end, billing_period, due_date } = req.body;
    if (!period_start || !period_end || !billing_period) {
      return res.status(400).json({ error: 'billing_period, period_start, and period_end are required' });
    }

    return await withTenant(req.user.society_id, async (client) => {
      const { policy, rows } = await computeVacancyPreview(client, req.user.society_id, {
        period_start,
        period_end,
      });

      const billingRunId = uuidv4();
      const now = new Date().toISOString();
      const effectiveDue = due_date || new Date(Date.now() + 15 * 86400000).toISOString().split('T')[0];
      let createdCount = 0;
      let skippedCount = 0;

      for (const row of rows) {
        if (!row.member_id || row.original_amount <= 0) {
          skippedCount += 1;
          continue;
        }
        // Idempotency: skip if a non-rejected bill already exists for this flat & billing_period
        const dupR = await client.query(
          `SELECT id FROM bills WHERE flat_id = $1 AND billing_period = $2 AND status NOT IN ('REJECTED','CANCELLED') LIMIT 1`,
          [row.unit_id, billing_period]
        );
        if (dupR.rows[0]) {
          skippedCount += 1;
          continue;
        }

        const billId = uuidv4();
        const billNumber = `BIL-${Date.now().toString(36).toUpperCase()}-${row.flat_number}`;
        const vacancySummary = row.concession_amount > 0
          ? {
              request_numbers: row.request_numbers,
              eligible_days: row.eligible_days,
              period_days: row.period_days,
              concession_percentage: row.concession_percentage,
              policy_version: policy.version,
              policy_label: `${policy.calculation_method} · ${row.concession_percentage}%`,
              normal_eligible_amount: row.normal_eligible_amount,
              non_eligible_amount: row.non_eligible_amount,
            }
          : null;

        await client.query(
          `INSERT INTO bills (
            id, society_id, bill_number, flat_id, member_id, bill_type, billing_period,
            bill_date, due_date, amount, tax_amount, total_amount, paid_amount, status,
            description, created_by, vacancy_request_id, vacancy_concession_amount, original_amount, vacancy_summary, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,'MAINTENANCE',$6,$7,$8,$9,0,$9,0,'APPROVED',$10,$11,$12,$13,$14,$15,$16,$16)`,
          [
            billId,
            req.user.society_id,
            billNumber,
            row.unit_id,
            row.member_id,
            billing_period,
            now.split('T')[0],
            effectiveDue,
            row.net_amount,
            row.concession_amount > 0
              ? `Maintenance (${billing_period}) · Vacancy Concession -₹${row.concession_amount}`
              : `Maintenance (${billing_period})`,
            req.user.id,
            row.primary_request_id,
            row.concession_amount,
            row.original_amount,
            vacancySummary ? JSON.stringify(vacancySummary) : null,
            now,
          ]
        );

        for (const hb of row.head_breakdown) {
          if (hb.concessionAmount > 0) {
            await client.query(
              `INSERT INTO vacancy_billing_adjustments (
                id, society_id, unit_id, vacancy_request_id, invoice_id, billing_period,
                billing_period_start, billing_period_end, charge_head_id, charge_head_name,
                original_amount, eligible_days, period_days, concession_percentage,
                concession_amount, net_amount, policy_version_id, calculation_snapshot, billing_run_id, status
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'POSTED')
              ON CONFLICT DO NOTHING`,
              [
                uuidv4(),
                req.user.society_id,
                row.unit_id,
                row.primary_request_id,
                billId,
                billing_period,
                period_start,
                period_end,
                hb.charge_head_id,
                hb.charge_head_name,
                hb.originalAmount,
                row.eligible_days,
                row.period_days,
                hb.concessionPercentage,
                hb.concessionAmount,
                hb.netAmount,
                policy.id,
                JSON.stringify(hb),
                billingRunId,
              ]
            );
          }
        }
        createdCount += 1;
      }

      await syncBillingToAccounting(client, req.user.society_id);
      await logAudit(req, 'VACANCY_BILLING_COMMITTED', 'BILLING_RUN', billingRunId, null, {
        billing_period,
        createdCount,
        skippedCount,
      });

      return res.status(201).json({
        message: `Generated ${createdCount} bills (${skippedCount} skipped as already billed or unassigned)`,
        billing_run_id: billingRunId,
        created_count: createdCount,
        skipped_count: skippedCount,
      });
    });
  } catch (err) {
    console.error('commitVacancyBilling error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to commit vacancy billing' });
  }
};

// GET /api/vacancy/billing/:invoiceId/adjustments
exports.getInvoiceVacancyAdjustments = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const r = await client.query(
        'SELECT * FROM vacancy_billing_adjustments WHERE invoice_id = $1 ORDER BY created_at ASC',
        [req.params.invoiceId]
      );
      return res.json({ adjustments: r.rows });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load invoice adjustments' });
  }
};

// GET /api/vacancy/admin/reports
exports.getReports = async (req, res) => {
  try {
    return await withTenant(req.user.society_id, async (client) => {
      await ensureVacancyTables(client);
      const adjR = await client.query(
        `SELECT a.*, vr.request_number, f.flat_number, w.name AS wing_name
         FROM vacancy_billing_adjustments a
         LEFT JOIN vacancy_requests vr ON vr.id = a.vacancy_request_id
         LEFT JOIN platform.flats f ON f.id = a.unit_id
         LEFT JOIN platform.wings w ON w.id = f.wing_id
         WHERE a.society_id = $1
         ORDER BY a.created_at DESC LIMIT 500`,
        [req.user.society_id]
      );
      if (req.query.format === 'csv') {
        const headers = ['Request #', 'Wing', 'Flat', 'Billing Period', 'Charge Head', 'Original', 'Vacant Days', 'Period Days', 'Concession %', 'Concession Amt', 'Net Amt'];
        const csvRows = [
          headers.join(','),
          ...adjR.rows.map((r) => [
            r.request_number || '',
            r.wing_name || '',
            r.flat_number || '',
            r.billing_period || '',
            `"${String(r.charge_head_name || '').replace(/"/g, '""')}"`,
            r.original_amount,
            r.eligible_days,
            r.period_days,
            r.concession_percentage,
            r.concession_amount,
            r.net_amount,
          ].join(',')),
        ];
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="vacancy_concessions_report.csv"');
        return res.send(csvRows.join('\r\n'));
      }
      return res.json({ adjustments: adjR.rows });
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load vacancy reports' });
  }
};

// POST /api/vacancy/upload-doc
exports.uploadSupportingDoc = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    const url = `/uploads/vacancy/${req.file.filename}`;
    return res.json({ url, filename: req.file.originalname });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to upload supporting document' });
  }
};

// Daily Scheduled Job: Refresh vacancy states + send upcoming return reminders & overdue alerts
exports.runVacancyDailyMaintenance = async () => {
  if (!isPostgresEnabled || !pool) return { processedSocieties: 0, remindersSent: 0, overdueAlerts: 0 };
  let processedSocieties = 0;
  let remindersSent = 0;
  let overdueAlerts = 0;

  try {
    const socR = await pool.query(
      "SELECT id, name FROM platform.societies WHERE status IN ('ACTIVE','TRIAL')"
    );

    for (const soc of socR.rows) {
      processedSocieties += 1;
      await withTenant(soc.id, async (client) => {
        await ensureVacancyTables(client);
        const policy = await ensureDefaultPolicy(client, soc.id, 'system');
        await refreshVacancyStates(client, soc.id, policy);

        const remDays = Number(policy?.return_reminder_days ?? 3);
        const upcomingR = await client.query(
          `SELECT * FROM vacancy_requests
           WHERE society_id = $1 AND status = 'VACANT_ACTIVE'
             AND actual_return_date IS NULL
             AND reminder_sent_at IS NULL
             AND COALESCE(approved_end_date, expected_end_date) BETWEEN CURRENT_DATE AND (CURRENT_DATE + ($2::int * INTERVAL '1 day'))`,
          [soc.id, remDays]
        );

        for (const vr of upcomingR.rows) {
          await pool.query(
            `INSERT INTO platform.notifications (id, user_id, title, body, message, type, target_type, target_id, target_society_id, priority, action_url, is_read, created_at)
             VALUES ($1,$2,$3,$4,$4,'VACANCY_REMINDER','USER',$2,$5,'HIGH','/dashboard/vacancy',0,NOW())`,
            [
              uuidv4(),
              vr.owner_user_id,
              `Vacancy Return Reminder (${vr.request_number})`,
              `Your approved vacancy period for flat ${vr.flat_number} ends on ${String(vr.approved_end_date || vr.expected_end_date).slice(0, 10)}. Please confirm your return or request an extension.`,
              soc.id,
            ]
          ).catch(() => {});
          await client.query('UPDATE vacancy_requests SET reminder_sent_at = NOW() WHERE id = $1', [vr.id]);
          remindersSent += 1;
        }

        const overdueR = await client.query(
          `SELECT * FROM vacancy_requests
           WHERE society_id = $1 AND status = 'EXPIRED_UNCONFIRMED'
             AND overdue_alert_sent_at IS NULL`,
          [soc.id]
        );

        for (const vr of overdueR.rows) {
          await pool.query(
            `INSERT INTO platform.notifications (id, user_id, title, body, message, type, target_type, target_id, target_society_id, priority, action_url, is_read, created_at)
             VALUES ($1,$2,$3,$4,$4,'VACANCY_OVERDUE','USER',$2,$5,'HIGH','/dashboard/vacancy',0,NOW())`,
            [
              uuidv4(),
              vr.owner_user_id,
              `Return Confirmation Overdue (${vr.request_number})`,
              `Expected return date for flat ${vr.flat_number} has passed without confirmation. Concession is paused until confirmed.`,
              soc.id,
            ]
          ).catch(() => {});
          await client.query('UPDATE vacancy_requests SET overdue_alert_sent_at = NOW() WHERE id = $1', [vr.id]);
          overdueAlerts += 1;
        }
      }).catch(() => {});
    }
  } catch (err) {
    console.error('runVacancyDailyMaintenance error:', err.message);
  }
  return { processedSocieties, remindersSent, overdueAlerts };
};

// POST /api/vacancy/admin/run-reminders
exports.triggerReminders = async (req, res) => {
  const result = await exports.runVacancyDailyMaintenance();
  return res.json({ message: 'Vacancy reminders & state refresh completed', ...result });
};

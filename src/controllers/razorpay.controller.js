const crypto = require('crypto');
const https = require('https');
const { v4: uuidv4 } = require('uuid');
const { withTenant, isPostgresEnabled, pool } = require('../config/postgres');
const { getDb } = require('../config/database');
const { logAudit } = require('./audit.controller');
const { syncBillingToAccounting } = require('./accounting.controller');

const getRazorpayKeys = () => ({
  keyId: (process.env.RAZORPAY_KEY_ID || process.env.RZP_key_id || process.env.RZP_KEY_ID || '').trim(),
  keySecret: (process.env.RAZORPAY_KEY_SECRET || process.env.RZP_key_secret || process.env.RZP_KEY_SECRET || '').trim(),
  webhookSecret: (process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RZP_WEBHOOK_SECRET || '').trim(),
});

const isConfigured = () => {
  const { keyId, keySecret } = getRazorpayKeys();
  return Boolean(keyId && keySecret);
};

const razorpayRequest = (method, path, bodyObj) =>
  new Promise((resolve, reject) => {
    const { keyId, keySecret } = getRazorpayKeys();
    const payload = bodyObj ? JSON.stringify(bodyObj) : '';
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

    const req = https.request(
      {
        hostname: 'api.razorpay.com',
        port: 443,
        path,
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = data ? JSON.parse(data) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
            } else {
              const rawDesc = parsed?.error?.description || `Razorpay API error (${res.statusCode})`;
              const msg = res.statusCode === 429
                ? 'Razorpay rate limit reached. Please wait a few seconds and try again.'
                : rawDesc;
              const err = new Error(msg);
              err.statusCode = res.statusCode;
              err.razorpayError = parsed?.error || parsed;
              reject(err);
            }
          } catch (e) {
            reject(new Error('Invalid response from Razorpay API'));
          }
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Razorpay API request timed out'));
    });

    if (payload) req.write(payload);
    req.end();
  });

const ensurePaymentOrderTables = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS payment_orders (
      id TEXT PRIMARY KEY,
      society_id TEXT,
      bill_id TEXT,
      member_id TEXT,
      razorpay_order_id TEXT UNIQUE NOT NULL,
      razorpay_payment_id TEXT,
      amount NUMERIC(12,2) NOT NULL,
      currency TEXT DEFAULT 'INR',
      status TEXT DEFAULT 'CREATED',
      payment_method TEXT,
      failure_code TEXT,
      failure_reason TEXT,
      receipt TEXT,
      notes JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_gateway_tx_unique
    ON payments (gateway_transaction_id)
    WHERE gateway_transaction_id IS NOT NULL;
  `).catch(() => {});
  await client.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS route_account_id TEXT`).catch(() => {});
  await client.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS transfer_amount NUMERIC(12,2) DEFAULT 0`).catch(() => {});
  await client.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS platform_fee NUMERIC(12,2) DEFAULT 0`).catch(() => {});
  await client.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS settlement_status TEXT DEFAULT 'PENDING_SETTLEMENT'`).catch(() => {});
  await client.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS settlement_status TEXT DEFAULT 'PENDING_SETTLEMENT'`).catch(() => {});
  await client.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS route_account_id TEXT`).catch(() => {});
};

const ensureSocietyBankColumns = async () => {
  if (!isPostgresEnabled || !pool) return;
  const cols = [
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS bank_account_holder TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS bank_name TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS bank_account_number TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS bank_ifsc TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS upi_id TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS razorpay_linked_account_id TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS razorpay_product_id TEXT`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS razorpay_route_enabled BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS platform_fee_percent NUMERIC(5,2) DEFAULT 0`,
    `ALTER TABLE platform.societies ADD COLUMN IF NOT EXISTS payout_kyc_status TEXT DEFAULT 'NOT_CONFIGURED'`,
  ];
  for (const sql of cols) {
    await pool.query(sql).catch(() => {});
  }
};

const maskAccountNumber = (acc) => {
  const s = String(acc || '').trim();
  if (!s) return '';
  if (s.length <= 4) return s;
  return `${'•'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`;
};

/**
 * Atomically settles a verified Razorpay payment inside a DB transaction.
 * Guarantees idempotency (prevents double payment / duplicate ledger vouchers).
 */
const settleVerifiedPayment = async (
  client,
  societyId,
  { bill_id, member_id, amount, razorpay_order_id, razorpay_payment_id, payment_method, req }
) => {
  await ensurePaymentOrderTables(client);
  await client.query('BEGIN');
  try {
    // 1. Idempotency check: has this razorpay_payment_id already been settled?
    const existingPay = await client.query(
      'SELECT * FROM payments WHERE gateway_transaction_id = $1 LIMIT 1',
      [razorpay_payment_id]
    );
    if (existingPay.rows[0]) {
      let billRow = null;
      if (bill_id) {
        const bR = await client.query('SELECT * FROM bills WHERE id = $1 LIMIT 1', [bill_id]);
        billRow = bR.rows[0] || null;
      }
      await client.query('COMMIT');
      return { alreadyProcessed: true, payment: existingPay.rows[0], bill: billRow };
    }

    // 2. Lock the bill row FOR UPDATE to prevent concurrent double-crediting
    let billRow = null;
    if (bill_id) {
      const bR = await client.query('SELECT * FROM bills WHERE id = $1 FOR UPDATE', [bill_id]);
      billRow = bR.rows[0] || null;
      if (!billRow) {
        await client.query('ROLLBACK');
        const err = new Error('Bill not found');
        err.statusCode = 404;
        throw err;
      }
      const total = Number(billRow.total_amount || 0);
      const paid = Number(billRow.paid_amount || 0);
      const remaining = Math.max(0, total - paid);
      if (billRow.status === 'PAID' || remaining <= 0) {
        await client.query('ROLLBACK');
        const err = new Error('This bill is already paid in full');
        err.statusCode = 409;
        throw err;
      }
    }

    const now = new Date().toISOString();
    const paymentId = uuidv4();
    const paidAmt = Number(amount);

    // 3. Insert SUCCESS payment record (with settlement status from order if Route split)
    let settlementStatus = 'PENDING_SETTLEMENT';
    let routeAccountId = null;
    if (razorpay_order_id) {
      const ordR = await client.query(
        'SELECT route_account_id, settlement_status FROM payment_orders WHERE razorpay_order_id = $1 LIMIT 1',
        [razorpay_order_id]
      );
      if (ordR.rows[0]) {
        routeAccountId = ordR.rows[0].route_account_id || null;
        settlementStatus = ordR.rows[0].settlement_status || (routeAccountId ? 'ROUTE_SPLIT' : 'PENDING_SETTLEMENT');
      }
    }

    const insertPay = await client.query(
      `INSERT INTO payments (
        id, society_id, bill_id, member_id, amount, payment_method,
        payment_reference, gateway_transaction_id, status, settlement_status, route_account_id, payment_date, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'SUCCESS',$9,$10,$11,$11)
      RETURNING *`,
      [
        paymentId,
        societyId,
        bill_id || null,
        member_id,
        paidAmt,
        payment_method || 'RAZORPAY_ONLINE',
        razorpay_payment_id,
        razorpay_payment_id,
        settlementStatus,
        routeAccountId,
        now,
      ]
    );

    // 4. Update bill paid_amount & status
    if (billRow) {
      const newPaid = Number(billRow.paid_amount || 0) + paidAmt;
      const total = Number(billRow.total_amount || 0);
      const newStatus = newPaid >= total ? 'PAID' : 'PARTIALLY_PAID';
      const updatedBillR = await client.query(
        'UPDATE bills SET paid_amount = $1, status = $2, updated_at = $3 WHERE id = $4 RETURNING *',
        [newPaid, newStatus, now, bill_id]
      );
      billRow = updatedBillR.rows[0];
    }

    // 5. Mark payment_orders as CAPTURED
    if (razorpay_order_id) {
      await client.query(
        `UPDATE payment_orders
         SET status = 'CAPTURED', razorpay_payment_id = $1, payment_method = $2, updated_at = NOW()
         WHERE razorpay_order_id = $3`,
        [razorpay_payment_id, payment_method || 'RAZORPAY_ONLINE', razorpay_order_id]
      );
    }

    await client.query('COMMIT');

    // 6. Post double-entry Receipt Voucher to Accounting Ledger (DEBIT Bank, CREDIT AR)
    if (typeof syncBillingToAccounting === 'function') {
      await syncBillingToAccounting(client, societyId).catch((e) => console.error('Ledger sync warning:', e.message));
    }

    if (req) {
      await logAudit(req, 'RAZORPAY_PAYMENT_CAPTURED', 'PAYMENT', paymentId, null, {
        bill_id,
        amount: paidAmt,
        razorpay_order_id,
        razorpay_payment_id,
      });
    }

    return { alreadyProcessed: false, payment: insertPay.rows[0], bill: billRow };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
};

// GET /api/payments/razorpay/config
exports.getConfig = (req, res) => {
  const { keyId } = getRazorpayKeys();
  res.json({
    configured: isConfigured(),
    key_id: isConfigured() ? keyId : null,
    currency: 'INR',
  });
};

// POST /api/payments/razorpay/create-order
exports.createOrder = async (req, res) => {
  try {
    if (!isConfigured()) {
      return res.status(503).json({
        error: 'Razorpay is not configured yet. Please add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in backend .env.',
        code: 'RAZORPAY_NOT_CONFIGURED',
      });
    }

    const { bill_id, amount } = req.body;
    if (!bill_id) {
      return res.status(400).json({ error: 'bill_id is required' });
    }

    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.status(400).json({ error: 'PostgreSQL tenant context is required for Razorpay orders' });
    }

    return await withTenant(req.user.society_id, async (client) => {
      await ensurePaymentOrderTables(client);

      const bR = await client.query('SELECT * FROM bills WHERE id = $1 LIMIT 1', [bill_id]);
      const bill = bR.rows[0];
      if (!bill) {
        return res.status(404).json({ error: 'Bill not found' });
      }
      if (['PAID', 'REJECTED', 'CANCELLED'].includes(String(bill.status || '').toUpperCase())) {
        return res.status(409).json({ error: `Cannot pay a bill with status ${bill.status}` });
      }

      const total = Number(bill.total_amount || 0);
      const alreadyPaid = Number(bill.paid_amount || 0);
      const remaining = Math.max(0, total - alreadyPaid);
      if (remaining <= 0) {
        return res.status(409).json({ error: 'Bill is already paid in full' });
      }

      const requestedAmt = amount !== undefined && amount !== null && amount !== ''
        ? parseFloat(amount)
        : remaining;

      if (Number.isNaN(requestedAmt) || requestedAmt <= 0) {
        return res.status(400).json({ error: 'Amount must be greater than 0' });
      }
      if (requestedAmt > remaining) {
        return res.status(400).json({
          error: `Amount (₹${requestedAmt}) exceeds remaining balance (₹${remaining})`,
        });
      }

      const amountPaise = Math.round(requestedAmt * 100);
      const receipt = `rcpt_${String(bill.bill_number || bill.id).slice(0, 24)}_${Date.now().toString().slice(-6)}`;

      // Check Society's Razorpay Route Linked Account for automatic split transfer
      await ensureSocietyBankColumns();
      const socR = await pool.query(
        'SELECT razorpay_linked_account_id, razorpay_route_enabled, platform_fee_percent FROM platform.societies WHERE id = $1 LIMIT 1',
        [req.user.society_id]
      );
      const soc = socR.rows[0] || {};
      const routeEnabled = Boolean(soc.razorpay_route_enabled && soc.razorpay_linked_account_id);
      const feePercent = routeEnabled ? Math.max(0, Math.min(10, Number(soc.platform_fee_percent || 0))) : 0;
      const platformFeePaise = routeEnabled ? Math.round(amountPaise * (feePercent / 100)) : 0;
      const transferPaise = routeEnabled ? Math.max(0, amountPaise - platformFeePaise) : 0;

      const notes = {
        society_id: req.user.society_id,
        bill_id: bill.id,
        bill_number: bill.bill_number || '',
        member_id: req.user.id,
        member_email: req.user.email || '',
        route_enabled: routeEnabled ? 'true' : 'false',
      };

      const orderPayload = {
        amount: amountPaise,
        currency: 'INR',
        receipt,
        notes,
      };
      if (routeEnabled && transferPaise > 0) {
        orderPayload.transfers = [
          {
            account: soc.razorpay_linked_account_id,
            amount: transferPaise,
            currency: 'INR',
            notes: {
              society_id: req.user.society_id,
              bill_id: bill.id,
              bill_number: bill.bill_number || '',
            },
            on_hold: false,
          },
        ];
      }

      const order = await razorpayRequest('POST', '/v1/orders', orderPayload);

      await client.query(
        `INSERT INTO payment_orders (
          id, society_id, bill_id, member_id, razorpay_order_id, amount, currency, status,
          route_account_id, transfer_amount, platform_fee, settlement_status, receipt, notes
        ) VALUES ($1,$2,$3,$4,$5,$6,'INR','CREATED',$7,$8,$9,$10,$11,$12)`,
        [
          uuidv4(),
          req.user.society_id,
          bill.id,
          req.user.id,
          order.id,
          requestedAmt,
          routeEnabled ? soc.razorpay_linked_account_id : null,
          transferPaise / 100,
          platformFeePaise / 100,
          routeEnabled ? 'ROUTE_SPLIT' : 'PENDING_SETTLEMENT',
          receipt,
          JSON.stringify(notes),
        ]
      );

      const { keyId } = getRazorpayKeys();
      return res.status(201).json({
        order_id: order.id,
        amount: order.amount, // in paise
        amount_inr: requestedAmt,
        currency: order.currency || 'INR',
        key_id: keyId,
        receipt,
        bill: {
          id: bill.id,
          bill_number: bill.bill_number,
          billing_period: bill.billing_period,
          total_amount: total,
          paid_amount: alreadyPaid,
          remaining_amount: remaining,
        },
      });
    });
  } catch (error) {
    console.error('Razorpay createOrder error:', error);
    return res.status(error.statusCode || 500).json({
      error: error.message || 'Failed to create Razorpay order',
    });
  }
};

// POST /api/payments/razorpay/verify
exports.verifyPayment = async (req, res) => {
  try {
    if (!isConfigured()) {
      return res.status(503).json({ error: 'Razorpay is not configured' });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, bill_id, payment_method } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing Razorpay verification fields' });
    }

    const { keySecret } = getRazorpayKeys();
    const expectedSig = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const sigBuf = Buffer.from(String(razorpay_signature));
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(400).json({ error: 'Invalid payment signature. Verification failed.' });
    }

    return await withTenant(req.user.society_id, async (client) => {
      await ensurePaymentOrderTables(client);

      const orderR = await client.query(
        'SELECT * FROM payment_orders WHERE razorpay_order_id = $1 LIMIT 1',
        [razorpay_order_id]
      );
      const orderRow = orderR.rows[0];
      const targetBillId = bill_id || orderRow?.bill_id;
      const paidAmount = orderRow ? Number(orderRow.amount) : Number(req.body.amount || 0);

      // Fetch exact payment method from Razorpay API if available
      let resolvedMethod = payment_method || 'RAZORPAY_ONLINE';
      try {
        const rzpPay = await razorpayRequest('GET', `/v1/payments/${razorpay_payment_id}`);
        if (rzpPay?.method) {
          resolvedMethod = `RAZORPAY_${String(rzpPay.method).toUpperCase()}`;
        }
      } catch (_) {}

      const settled = await settleVerifiedPayment(client, req.user.society_id, {
        bill_id: targetBillId,
        member_id: orderRow?.member_id || req.user.id,
        amount: paidAmount,
        razorpay_order_id,
        razorpay_payment_id,
        payment_method: resolvedMethod,
        req,
      });

      return res.json({
        status: 'SUCCESS',
        already_processed: settled.alreadyProcessed,
        message: 'Payment verified and ledger updated',
        payment: settled.payment,
        bill: settled.bill,
      });
    });
  } catch (error) {
    console.error('Razorpay verifyPayment error:', error);
    return res.status(error.statusCode || 500).json({
      error: error.message || 'Payment verification failed',
    });
  }
};

// POST /api/payments/razorpay/failed
exports.recordFailure = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, bill_id, error_code, error_description, amount } = req.body;
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.json({ status: 'FAILED', recorded: false });
    }

    return await withTenant(req.user.society_id, async (client) => {
      await ensurePaymentOrderTables(client);

      if (razorpay_order_id) {
        await client.query(
          `UPDATE payment_orders
           SET status = 'FAILED', razorpay_payment_id = COALESCE($1, razorpay_payment_id),
               failure_code = $2, failure_reason = $3, updated_at = NOW()
           WHERE razorpay_order_id = $4`,
          [razorpay_payment_id || null, error_code || 'PAYMENT_FAILED', error_description || 'Payment cancelled or failed', razorpay_order_id]
        );
      }

      // Log failed attempt in payments table (status = 'FAILED' so it never affects totals or ledger)
      const failId = uuidv4();
      await client.query(
        `INSERT INTO payments (
          id, society_id, bill_id, member_id, amount, payment_method,
          payment_reference, gateway_transaction_id, status, payment_date, created_at
        ) VALUES ($1,$2,$3,$4,$5,'RAZORPAY_FAILED',$6,$7,'FAILED',NOW(),NOW())
        ON CONFLICT DO NOTHING`,
        [
          failId,
          req.user.society_id,
          bill_id || null,
          req.user.id,
          Number(amount || 0),
          error_description || error_code || 'Payment failed',
          razorpay_payment_id || null,
        ]
      );

      await logAudit(req, 'RAZORPAY_PAYMENT_FAILED', 'PAYMENT', failId, null, {
        bill_id,
        razorpay_order_id,
        razorpay_payment_id,
        error_code,
        error_description,
      });

      return res.json({
        status: 'FAILED',
        recorded: true,
        error_code: error_code || 'PAYMENT_FAILED',
        error_description: error_description || 'Payment failed or cancelled by user',
      });
    });
  } catch (error) {
    console.error('Razorpay recordFailure error:', error);
    return res.status(500).json({ error: 'Failed to record payment failure' });
  }
};

// GET /api/payments/razorpay/status/:orderId
exports.getOrderStatus = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.status(404).json({ error: 'Order not found' });
    }
    return await withTenant(req.user.society_id, async (client) => {
      await ensurePaymentOrderTables(client);
      const r = await client.query(
        'SELECT * FROM payment_orders WHERE razorpay_order_id = $1 LIMIT 1',
        [req.params.orderId]
      );
      if (!r.rows[0]) return res.status(404).json({ error: 'Order not found' });
      return res.json({ order: r.rows[0] });
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch order status' });
  }
};

// POST /api/payments/razorpay/webhook (Public — verified via X-Razorpay-Signature)
exports.handleWebhook = async (req, res) => {
  try {
    const { webhookSecret } = getRazorpayKeys();
    const signature = req.headers['x-razorpay-signature'];

    if (!webhookSecret) {
      return res.status(503).json({ error: 'RAZORPAY_WEBHOOK_SECRET not configured' });
    }
    if (!signature || !req.rawBody) {
      return res.status(400).json({ error: 'Missing webhook signature or payload' });
    }

    const expected = crypto
      .createHmac('sha256', webhookSecret)
      .update(req.rawBody)
      .digest('hex');

    const sigBuf = Buffer.from(String(signature));
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const event = req.body?.event;

    // Handle Razorpay Route Linked Account KYC events
    if (event && event.startsWith('account.')) {
      const accEntity = req.body?.payload?.account?.entity;
      if (isPostgresEnabled && accEntity?.id) {
        await ensureSocietyBankColumns();
        const statusMap = {
          'account.activated': 'ACTIVATED',
          'account.under_review': 'UNDER_REVIEW',
          'account.needs_clarification': 'NEEDS_CLARIFICATION',
          'account.suspended': 'SUSPENDED',
        };
        const newKyc = statusMap[event] || String(accEntity.status || 'UNDER_REVIEW').toUpperCase();
        await pool.query(
          `UPDATE platform.societies
           SET payout_kyc_status = $1,
               razorpay_route_enabled = CASE WHEN $1 = 'ACTIVATED' THEN TRUE ELSE razorpay_route_enabled END,
               updated_at = NOW()
           WHERE razorpay_linked_account_id = $2`,
          [newKyc, accEntity.id]
        );
      }
      return res.json({ received: true, event });
    }

    const payEntity = req.body?.payload?.payment?.entity;
    if (!payEntity) {
      return res.json({ received: true });
    }

    const societyId = payEntity.notes?.society_id;
    const billId = payEntity.notes?.bill_id;
    const memberId = payEntity.notes?.member_id || 'system';
    const orderId = payEntity.order_id;
    const paymentId = payEntity.id;
    const amountInr = Number(payEntity.amount || 0) / 100;

    if (isPostgresEnabled && societyId) {
      await withTenant(societyId, async (client) => {
        await ensurePaymentOrderTables(client);
        if (event === 'payment.captured') {
          await settleVerifiedPayment(client, societyId, {
            bill_id: billId,
            member_id: memberId,
            amount: amountInr,
            razorpay_order_id: orderId,
            razorpay_payment_id: paymentId,
            payment_method: `RAZORPAY_${String(payEntity.method || 'ONLINE').toUpperCase()}`,
          });
        } else if (event === 'payment.failed') {
          if (orderId) {
            await client.query(
              `UPDATE payment_orders
               SET status = 'FAILED', razorpay_payment_id = $1, failure_code = $2, failure_reason = $3, updated_at = NOW()
               WHERE razorpay_order_id = $4`,
              [paymentId, payEntity.error_code || 'FAILED', payEntity.error_description || 'Payment failed', orderId]
            );
          }
        }
      });
    }

    return res.json({ received: true, event });
  } catch (error) {
    console.error('Razorpay webhook error:', error);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
};

// GET /api/payments/razorpay/society-bank
exports.getSocietyBank = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.status(400).json({ error: 'Society context required' });
    }
    await ensureSocietyBankColumns();
    const r = await pool.query(
      `SELECT id, name, bank_account_holder, bank_name, bank_account_number, bank_ifsc,
              upi_id, razorpay_linked_account_id, razorpay_route_enabled,
              platform_fee_percent, payout_kyc_status
       FROM platform.societies WHERE id = $1 LIMIT 1`,
      [req.user.society_id]
    );
    const s = r.rows[0];
    if (!s) return res.status(404).json({ error: 'Society not found' });

    return res.json({
      bank: {
        society_id: s.id,
        society_name: s.name,
        bank_account_holder: s.bank_account_holder || '',
        bank_name: s.bank_name || '',
        bank_account_number_masked: maskAccountNumber(s.bank_account_number),
        has_account_number: Boolean(s.bank_account_number),
        bank_ifsc: s.bank_ifsc || '',
        upi_id: s.upi_id || '',
        razorpay_linked_account_id: s.razorpay_linked_account_id || '',
        razorpay_route_enabled: Boolean(s.razorpay_route_enabled),
        platform_fee_percent: Number(s.platform_fee_percent || 0),
        payout_kyc_status: s.payout_kyc_status || 'NOT_CONFIGURED',
      },
    });
  } catch (error) {
    console.error('getSocietyBank error:', error);
    return res.status(500).json({ error: 'Failed to load society bank details' });
  }
};

// PUT /api/payments/razorpay/society-bank
exports.updateSocietyBank = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.status(400).json({ error: 'Society context required' });
    }
    await ensureSocietyBankColumns();

    const {
      bank_account_holder,
      bank_name,
      bank_account_number,
      bank_ifsc,
      upi_id,
      razorpay_linked_account_id,
      razorpay_route_enabled,
      platform_fee_percent,
    } = req.body;

    const cleanIfsc = String(bank_ifsc || '').trim().toUpperCase();
    if (cleanIfsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      return res.status(400).json({ error: 'Invalid IFSC code format (e.g. HDFC0000142)' });
    }

    const cleanAcc = String(bank_account_number || '').replace(/\s+/g, '');
    if (cleanAcc && !/^\d{9,18}$/.test(cleanAcc)) {
      return res.status(400).json({ error: 'Bank account number must be 9 to 18 digits' });
    }

    const cleanRouteId = String(razorpay_linked_account_id || '').trim();
    if (cleanRouteId && !/^acc_[A-Za-z0-9]+$/.test(cleanRouteId)) {
      return res.status(400).json({ error: 'Razorpay Linked Account ID must start with acc_ (e.g. acc_N8x9Yz1234)' });
    }

    const currentR = await pool.query(
      'SELECT bank_account_number FROM platform.societies WHERE id = $1 LIMIT 1',
      [req.user.society_id]
    );
    const effectiveAcc = cleanAcc || currentR.rows[0]?.bank_account_number || null;
    const routeEnabled = Boolean(razorpay_route_enabled && cleanRouteId);
    const kycStatus = routeEnabled
      ? 'VERIFIED'
      : effectiveAcc && cleanIfsc
        ? 'BANK_SAVED_PENDING_ROUTE'
        : 'NOT_CONFIGURED';

    await pool.query(
      `UPDATE platform.societies
       SET bank_account_holder = $1,
           bank_name = $2,
           bank_account_number = COALESCE($3, bank_account_number),
           bank_ifsc = $4,
           upi_id = $5,
           razorpay_linked_account_id = $6,
           razorpay_route_enabled = $7,
           platform_fee_percent = $8,
           payout_kyc_status = $9,
           updated_at = NOW()
       WHERE id = $10`,
      [
        String(bank_account_holder || '').trim() || null,
        String(bank_name || '').trim() || null,
        cleanAcc || null,
        cleanIfsc || null,
        String(upi_id || '').trim() || null,
        cleanRouteId || null,
        routeEnabled,
        Math.max(0, Math.min(10, Number(platform_fee_percent || 0))),
        kycStatus,
        req.user.society_id,
      ]
    );

    await logAudit(req, 'SOCIETY_BANK_UPDATED', 'SOCIETY', req.user.society_id, null, {
      bank_name,
      bank_ifsc: cleanIfsc,
      razorpay_route_enabled: routeEnabled,
      payout_kyc_status: kycStatus,
    });

    return res.json({
      message: routeEnabled
        ? 'Society bank & Razorpay Route split active'
        : 'Society bank details saved',
      payout_kyc_status: kycStatus,
    });
  } catch (error) {
    console.error('updateSocietyBank error:', error);
    return res.status(500).json({ error: 'Failed to save society bank details' });
  }
};

// POST /api/payments/razorpay/provision-route
// Automatically creates Razorpay Route Linked Account + Stakeholder + Bank Settlement from panel
exports.provisionRouteAccount = async (req, res) => {
  try {
    if (!isConfigured()) {
      return res.status(503).json({
        error: 'Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in backend .env first.',
        code: 'RAZORPAY_NOT_CONFIGURED',
      });
    }
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.status(400).json({ error: 'Society context required' });
    }
    await ensureSocietyBankColumns();

    const targetSocietyId = req.body?.society_id && req.user.role === 'PLATFORM_ADMIN'
      ? req.body.society_id
      : req.user.society_id;

    const socR = await pool.query('SELECT * FROM platform.societies WHERE id = $1 LIMIT 1', [targetSocietyId]);
    const soc = socR.rows[0];
    if (!soc) return res.status(404).json({ error: 'Society not found' });

    const holder = String(req.body?.bank_account_holder || soc.bank_account_holder || soc.name || '').trim();
    const accNum = String(req.body?.bank_account_number || soc.bank_account_number || '').replace(/\s+/g, '');
    const ifsc = String(req.body?.bank_ifsc || soc.bank_ifsc || '').trim().toUpperCase();
    const email = String(req.body?.contact_email || soc.contact_email || req.user.email || '').trim();
    const phone = String(req.body?.contact_phone || soc.contact_phone || '9800000000').replace(/\D/g, '').slice(-10);
    const pan = String(req.body?.pan_number || soc.pan_number || '').trim().toUpperCase();
    const address = String(req.body?.address || soc.address || 'Society Office').trim();
    const city = String(req.body?.city || soc.city || 'Mumbai').trim();
    const state = String(req.body?.state || soc.state || 'Maharashtra').trim();
    const pincode = String(req.body?.pincode || soc.pincode || '400001').trim();

    if (!holder || !accNum || !ifsc) {
      return res.status(400).json({ error: 'Account Holder Name, Bank Account Number, and IFSC are required' });
    }
    if (!/^\d{9,18}$/.test(accNum)) {
      return res.status(400).json({ error: 'Bank Account Number must be 9 to 18 digits' });
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      return res.status(400).json({ error: 'Invalid IFSC code format (e.g. HDFC0000142)' });
    }

    // 1. Create Linked Account on Razorpay Route (if not already created)
    let linkedAccountId = soc.razorpay_linked_account_id;
    let accountStatus = 'CREATED';
    if (!linkedAccountId) {
      const accRes = await razorpayRequest('POST', '/v2/accounts', {
        email,
        phone,
        type: 'route',
        legal_business_name: holder,
        business_type: 'society',
        contact_name: soc.contact_name || holder,
        profile: {
          category: 'housing',
          subcategory: 'housing_society',
          addresses: {
            registered: {
              street1: address,
              street2: city,
              city,
              state,
              postal_code: pincode,
              country: 'IN',
            },
          },
        },
        ...(pan ? { legal_info: { pan } } : {}),
      });
      linkedAccountId = accRes.id;
      accountStatus = String(accRes.status || 'CREATED').toUpperCase();
    }

    // 2. Create Stakeholder (Authorized Signatory KYC)
    if (email && phone) {
      await razorpayRequest('POST', `/v2/accounts/${linkedAccountId}/stakeholders`, {
        name: soc.contact_name || holder,
        email,
        phone: { primary: phone },
        relationship: { director: true, executive: true },
        ...(pan ? { kyc: { pan } } : {}),
      }).catch(() => {});
    }

    // 3. Request Route Product & Configure Bank Settlement Account
    let productId = soc.razorpay_product_id;
    if (!productId) {
      const prodRes = await razorpayRequest('POST', `/v2/accounts/${linkedAccountId}/products`, {
        product_name: 'route',
        tnc_accepted: true,
      }).catch(() => null);
      productId = prodRes?.id || null;
    }

    let finalKycStatus = accountStatus;
    if (productId) {
      const patchRes = await razorpayRequest('PATCH', `/v2/accounts/${linkedAccountId}/products/${productId}`, {
        settlements: {
          account_number: accNum,
          ifsc_code: ifsc,
          beneficiary_name: holder,
        },
        tnc_accepted: true,
      }).catch(() => null);
      if (patchRes?.activation_status) {
        finalKycStatus = String(patchRes.activation_status).toUpperCase();
      }
    }

    const isActivated = finalKycStatus === 'ACTIVATED';
    await pool.query(
      `UPDATE platform.societies
       SET bank_account_holder = $1,
           bank_account_number = $2,
           bank_ifsc = $3,
           pan_number = COALESCE($4, pan_number),
           razorpay_linked_account_id = $5,
           razorpay_product_id = $6,
           razorpay_route_enabled = TRUE,
           payout_kyc_status = $7,
           updated_at = NOW()
       WHERE id = $8`,
      [
        holder,
        accNum,
        ifsc,
        pan || null,
        linkedAccountId,
        productId,
        finalKycStatus,
        targetSocietyId,
      ]
    );

    await logAudit(req, 'RAZORPAY_ROUTE_PROVISIONED', 'SOCIETY', targetSocietyId, null, {
      linkedAccountId,
      productId,
      finalKycStatus,
    });

    return res.json({
      message: isActivated
        ? 'Razorpay Route Linked Account created & ACTIVATED!'
        : `Razorpay Route Linked Account created (${linkedAccountId}). Status: ${finalKycStatus}`,
      razorpay_linked_account_id: linkedAccountId,
      razorpay_product_id: productId,
      payout_kyc_status: finalKycStatus,
      razorpay_route_enabled: true,
    });
  } catch (error) {
    console.error('provisionRouteAccount error:', error);
    return res.status(error.statusCode || 500).json({
      error: error.message || 'Failed to provision Razorpay Route account',
    });
  }
};

// GET /api/payments/razorpay/sync-route-status
exports.syncRouteStatus = async (req, res) => {
  try {
    if (!isConfigured()) {
      return res.status(503).json({ error: 'Razorpay keys not configured in .env' });
    }
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.status(400).json({ error: 'Society context required' });
    }
    await ensureSocietyBankColumns();

    const targetSocietyId = req.query?.society_id && req.user.role === 'PLATFORM_ADMIN'
      ? req.query.society_id
      : req.user.society_id;

    const socR = await pool.query(
      'SELECT razorpay_linked_account_id, razorpay_product_id FROM platform.societies WHERE id = $1 LIMIT 1',
      [targetSocietyId]
    );
    const soc = socR.rows[0];
    if (!soc?.razorpay_linked_account_id) {
      return res.status(404).json({ error: 'No Razorpay Linked Account found for this society yet' });
    }

    const acc = await razorpayRequest('GET', `/v2/accounts/${soc.razorpay_linked_account_id}`);
    let kycStatus = String(acc.status || 'UNDER_REVIEW').toUpperCase();
    let requirements = [];

    if (soc.razorpay_product_id) {
      const prod = await razorpayRequest(
        'GET',
        `/v2/accounts/${soc.razorpay_linked_account_id}/products/${soc.razorpay_product_id}`
      ).catch(() => null);
      if (prod?.activation_status) {
        kycStatus = String(prod.activation_status).toUpperCase();
      }
      if (Array.isArray(prod?.requirements)) {
        requirements = prod.requirements;
      }
    }

    await pool.query(
      `UPDATE platform.societies
       SET payout_kyc_status = $1,
           razorpay_route_enabled = CASE WHEN $1 = 'ACTIVATED' THEN TRUE ELSE razorpay_route_enabled END,
           updated_at = NOW()
       WHERE id = $2`,
      [kycStatus, targetSocietyId]
    );

    return res.json({
      razorpay_linked_account_id: soc.razorpay_linked_account_id,
      payout_kyc_status: kycStatus,
      requirements,
    });
  } catch (error) {
    console.error('syncRouteStatus error:', error);
    return res.status(error.statusCode || 500).json({
      error: error.message || 'Failed to sync Razorpay KYC status',
    });
  }
};

// GET /api/payments/razorpay/collection-tracker (Admin/Treasurer: who paid vs who hasn't)
exports.getCollectionTracker = async (req, res) => {
  try {
    if (!isPostgresEnabled || !req.user?.society_id) {
      return res.json({ summary: {}, records: [] });
    }
    return await withTenant(req.user.society_id, async (client) => {
      await ensurePaymentOrderTables(client);

      const billsR = await client.query(`
        SELECT b.*,
               u.first_name, u.last_name, u.wing, u.flat_number, u.phone, u.email,
               lp.payment_method AS last_payment_method,
               lp.payment_reference AS last_payment_reference,
               lp.payment_date AS last_payment_date,
               lp.settlement_status AS last_settlement_status,
               COALESCE(fc.failed_count, 0)::int AS failed_attempts,
               fc.last_failure_reason
        FROM bills b
        LEFT JOIN platform.users u ON u.id = b.member_id
        LEFT JOIN LATERAL (
          SELECT p.payment_method, p.payment_reference, p.payment_date, p.settlement_status
          FROM payments p
          WHERE p.bill_id = b.id AND p.status = 'SUCCESS'
          ORDER BY p.payment_date DESC
          LIMIT 1
        ) lp ON TRUE
        LEFT JOIN LATERAL (
          SELECT COUNT(*) AS failed_count, MAX(p.payment_reference) AS last_failure_reason
          FROM payments p
          WHERE p.bill_id = b.id AND p.status = 'FAILED'
        ) fc ON TRUE
        WHERE (b.society_id = $1 OR b.society_id IS NULL)
          AND b.status NOT IN ('REJECTED', 'CANCELLED')
        ORDER BY b.created_at DESC
      `, [req.user.society_id]);

      const now = new Date();
      now.setHours(0, 0, 0, 0);

      let paidCount = 0;
      let partialCount = 0;
      let unpaidCount = 0;
      let overdueCount = 0;
      let totalBilled = 0;
      let totalCollected = 0;
      let routeSettledAmount = 0;
      let pendingSettlementAmount = 0;

      const records = billsR.rows.map((r) => {
        const total = Number(r.total_amount || 0);
        const paid = Number(r.paid_amount || 0);
        const balance = Math.max(0, total - paid);
        const rawStatus = String(r.status || 'PENDING').toUpperCase();
        const isOverdue =
          rawStatus === 'OVERDUE' ||
          (balance > 0 && r.due_date && new Date(r.due_date) < now);

        let category = 'UNPAID';
        if (rawStatus === 'PAID' || (total > 0 && paid >= total)) {
          category = 'PAID';
          paidCount += 1;
        } else if (paid > 0 && paid < total) {
          category = 'PARTIAL';
          partialCount += 1;
        } else if (isOverdue) {
          category = 'OVERDUE';
          overdueCount += 1;
          unpaidCount += 1;
        } else {
          category = 'UNPAID';
          unpaidCount += 1;
        }

        totalBilled += total;
        totalCollected += paid;
        if (paid > 0) {
          if (r.last_settlement_status === 'ROUTE_SPLIT') {
            routeSettledAmount += paid;
          } else {
            pendingSettlementAmount += paid;
          }
        }

        return {
          bill_id: r.id,
          bill_number: r.bill_number,
          billing_period: r.billing_period,
          due_date: r.due_date,
          member_id: r.member_id,
          member_name: `${r.first_name || ''} ${r.last_name || ''}`.trim() || 'Resident',
          wing: r.wing || '',
          flat_number: r.flat_number || '',
          phone: r.phone || '',
          email: r.email || '',
          total_amount: total,
          paid_amount: paid,
          balance_due: balance,
          status: rawStatus,
          category,
          payment_method: r.last_payment_method || null,
          payment_reference: r.last_payment_reference || null,
          paid_at: r.last_payment_date || null,
          settlement_status: paid > 0 ? (r.last_settlement_status || 'PENDING_SETTLEMENT') : null,
          failed_attempts: r.failed_attempts || 0,
          last_failure_reason: r.last_failure_reason || null,
        };
      });

      return res.json({
        summary: {
          total_bills: records.length,
          paid_count: paidCount,
          partial_count: partialCount,
          unpaid_count: unpaidCount,
          overdue_count: overdueCount,
          total_billed: totalBilled,
          total_collected: totalCollected,
          total_outstanding: Math.max(0, totalBilled - totalCollected),
          route_settled_amount: routeSettledAmount,
          pending_settlement_amount: pendingSettlementAmount,
        },
        records,
      });
    });
  } catch (error) {
    console.error('getCollectionTracker error:', error);
    return res.status(500).json({ error: 'Failed to load collection tracker' });
  }
};

const SUBSCRIPTION_PLAN_RATES = {
  CORE: 25,
  PRO: 45,
  ENTERPRISE: 75,
};

const ensureSubscriptionPaymentsTable = async () => {
  if (!isPostgresEnabled || !pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.subscription_payments (
      id TEXT PRIMARY KEY,
      society_id TEXT NOT NULL,
      society_name TEXT,
      plan TEXT NOT NULL,
      billing_cycle TEXT DEFAULT 'MONTHLY',
      amount NUMERIC(12,2) NOT NULL,
      razorpay_order_id TEXT UNIQUE NOT NULL,
      razorpay_payment_id TEXT,
      status TEXT DEFAULT 'CREATED',
      paid_by TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `).catch(() => {});
};

// POST /api/payments/razorpay/subscription/create-order (Tenant pays AapkiSociety Master Account)
exports.createSubscriptionOrder = async (req, res) => {
  try {
    if (!isConfigured()) {
      return res.status(503).json({
        error: 'Razorpay keys are not configured in backend .env yet.',
        code: 'RAZORPAY_NOT_CONFIGURED',
      });
    }
    if (!isPostgresEnabled || !pool) {
      return res.status(400).json({ error: 'PostgreSQL is required for subscription payments' });
    }
    await ensureSubscriptionPaymentsTable();

    const targetSocietyId = req.body?.society_id && req.user.role === 'PLATFORM_ADMIN'
      ? req.body.society_id
      : req.user.society_id;
    if (!targetSocietyId) {
      return res.status(400).json({ error: 'society_id is required' });
    }

    const socR = await pool.query('SELECT * FROM platform.societies WHERE id = $1 LIMIT 1', [targetSocietyId]);
    const soc = socR.rows[0];
    if (!soc) return res.status(404).json({ error: 'Society not found' });

    const plan = String(req.body?.plan || soc.subscription_plan || 'CORE').toUpperCase();
    const cycle = String(req.body?.billing_cycle || 'MONTHLY').toUpperCase() === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
    let perUnit = SUBSCRIPTION_PLAN_RATES[plan] || SUBSCRIPTION_PLAN_RATES.CORE;
    try {
      const planR = await pool.query(
        'SELECT price FROM platform.subscription_plans WHERE UPPER(code) = $1 LIMIT 1',
        [plan]
      );
      if (planR.rows[0]?.price !== undefined && planR.rows[0]?.price !== null) {
        perUnit = Number(planR.rows[0].price);
      }
    } catch (_) {}
    const units = Math.max(10, Number(soc.total_units || 50));
    const months = cycle === 'YEARLY' ? 10 : 1; // 2 months free on yearly
    const computedAmount = perUnit * units * months;
    const finalAmount = req.body?.amount ? parseFloat(req.body.amount) : computedAmount;

    if (Number.isNaN(finalAmount) || finalAmount <= 0) {
      return res.status(400).json({ error: 'Invalid subscription amount' });
    }

    const amountPaise = Math.round(finalAmount * 100);
    const receipt = `sub_${String(targetSocietyId).slice(0, 12)}_${Date.now().toString().slice(-6)}`;

    // Master-only order (NO Route transfers -> 100% goes to AapkiSociety main account)
    const order = await razorpayRequest('POST', '/v1/orders', {
      amount: amountPaise,
      currency: 'INR',
      receipt,
      notes: {
        payment_type: 'PLATFORM_SUBSCRIPTION',
        society_id: targetSocietyId,
        society_name: soc.name || '',
        plan,
        billing_cycle: cycle,
        paid_by: req.user.id,
      },
    });

    await pool.query(
      `INSERT INTO platform.subscription_payments (
        id, society_id, society_name, plan, billing_cycle, amount, razorpay_order_id, status, paid_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,'CREATED',$8)`,
      [uuidv4(), targetSocietyId, soc.name || '', plan, cycle, finalAmount, order.id, req.user.id]
    );

    const { keyId } = getRazorpayKeys();
    return res.status(201).json({
      order_id: order.id,
      amount: order.amount,
      amount_inr: finalAmount,
      currency: 'INR',
      key_id: keyId,
      plan,
      billing_cycle: cycle,
      society_name: soc.name,
    });
  } catch (error) {
    console.error('createSubscriptionOrder error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Failed to create subscription order' });
  }
};

// POST /api/payments/razorpay/subscription/verify
exports.verifySubscriptionPayment = async (req, res) => {
  try {
    if (!isConfigured()) return res.status(503).json({ error: 'Razorpay is not configured' });
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing Razorpay verification fields' });
    }

    const { keySecret } = getRazorpayKeys();
    const expectedSig = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const sigBuf = Buffer.from(String(razorpay_signature));
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(400).json({ error: 'Invalid subscription payment signature' });
    }

    await ensureSubscriptionPaymentsTable();
    const existingR = await pool.query(
      'SELECT * FROM platform.subscription_payments WHERE razorpay_order_id = $1 LIMIT 1',
      [razorpay_order_id]
    );
    const subOrder = existingR.rows[0];
    if (!subOrder) return res.status(404).json({ error: 'Subscription order not found' });

    if (subOrder.status === 'CAPTURED' && subOrder.razorpay_payment_id === razorpay_payment_id) {
      return res.json({ status: 'SUCCESS', already_processed: true, subscription: subOrder });
    }

    const daysToAdd = subOrder.billing_cycle === 'YEARLY' ? 365 : 30;
    const socR = await pool.query('SELECT renewal_date FROM platform.societies WHERE id = $1 LIMIT 1', [subOrder.society_id]);
    const currentRenewal = socR.rows[0]?.renewal_date ? new Date(socR.rows[0].renewal_date) : new Date();
    const baseDate = currentRenewal > new Date() ? currentRenewal : new Date();
    const newRenewal = new Date(baseDate.getTime() + daysToAdd * 86400000).toISOString().split('T')[0];

    await pool.query(
      `UPDATE platform.subscription_payments
       SET status = 'CAPTURED', razorpay_payment_id = $1, updated_at = NOW()
       WHERE razorpay_order_id = $2`,
      [razorpay_payment_id, razorpay_order_id]
    );

    await pool.query(
      `UPDATE platform.societies
       SET status = 'ACTIVE',
           subscription_status = 'ACTIVE',
           onboarding_state = 'ACTIVE',
           subscription_plan = $1,
           renewal_date = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [subOrder.plan, newRenewal, subOrder.society_id]
    );

    await logAudit(req, 'PLATFORM_SUBSCRIPTION_PAID', 'SOCIETY', subOrder.society_id, null, {
      plan: subOrder.plan,
      billing_cycle: subOrder.billing_cycle,
      amount: subOrder.amount,
      razorpay_payment_id,
      new_renewal_date: newRenewal,
    });

    return res.json({
      status: 'SUCCESS',
      message: `Subscription activated (${subOrder.plan} · valid until ${newRenewal})`,
      renewal_date: newRenewal,
      plan: subOrder.plan,
      razorpay_payment_id,
    });
  } catch (error) {
    console.error('verifySubscriptionPayment error:', error);
    return res.status(500).json({ error: 'Failed to verify subscription payment' });
  }
};

// GET /api/payments/razorpay/subscription/payments
exports.getSubscriptionPayments = async (req, res) => {
  try {
    if (!isPostgresEnabled || !pool) return res.json({ payments: [], total_revenue: 0 });
    await ensureSubscriptionPaymentsTable();

    const isSuperAdmin = req.user.role === 'PLATFORM_ADMIN';
    const r = isSuperAdmin
      ? await pool.query('SELECT * FROM platform.subscription_payments ORDER BY created_at DESC LIMIT 200')
      : await pool.query(
          'SELECT * FROM platform.subscription_payments WHERE society_id = $1 ORDER BY created_at DESC LIMIT 100',
          [req.user.society_id]
        );

    const totalRevenue = r.rows
      .filter((x) => x.status === 'CAPTURED')
      .reduce((sum, x) => sum + Number(x.amount || 0), 0);

    return res.json({ payments: r.rows, total_revenue: totalRevenue });
  } catch (error) {
    console.error('getSubscriptionPayments error:', error);
    return res.status(500).json({ error: 'Failed to load subscription payments' });
  }
};

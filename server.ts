import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
const firebaseConfig = fs.existsSync(firebaseConfigPath)
  ? JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8'))
  : { projectId: '' };

const RECEIPT_SIGNING_SECRET =
  process.env.RECEIPT_SIGNING_SECRET || crypto.randomBytes(32).toString('hex');

const ADMIN_EMAIL = 'usitakatelvin@gmail.com';

interface VerifiedAuthUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

interface AuthedRequest extends Request {
  auth?: VerifiedAuthUser;
}

// In-memory replay & duplicate transaction guard + webhook log
const redeemedReferences = new Map<
  string,
  { uid: string; amountNgn: number; verifiedAt: string; purpose: string }
>();
const webhookEvents: Array<{ event: string; reference: string; receivedAt: string }> = [];

// Cached Google x509 public certs for Firebase ID Token verification (no IAM needed)
let cachedCerts: { keys: Record<string, string>; expiresAt: number } | null = null;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedCerts && now < cachedCerts.expiresAt) {
    return cachedCerts.keys;
  }
  const resp = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!resp.ok) {
    throw new Error('Unable to fetch Firebase verification certificates');
  }
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
  const maxAgeMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600 * 1000;
  const keys = (await resp.json()) as Record<string, string>;
  cachedCerts = { keys, expiresAt: now + maxAgeMs };
  return keys;
}

function base64UrlDecode(segment: string): Buffer {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  return Buffer.from(pad ? normalized + '='.repeat(4 - pad) : normalized, 'base64');
}

async function verifyFirebaseIdToken(token: string): Promise<VerifiedAuthUser> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed bearer token');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Invalid token algorithm or key ID');
  }
  const certs = await getFirebasePublicCerts();
  const cert = certs[header.kid];
  if (!cert) {
    throw new Error('Unknown signing certificate');
  }
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const validSig = verifier.verify(cert, base64UrlDecode(signatureB64));
  if (!validSig) {
    throw new Error('Invalid token signature');
  }

  const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
  };
  const nowSec = Math.floor(Date.now() / 1000);
  if (firebaseConfig.projectId && payload.aud !== firebaseConfig.projectId) {
    throw new Error('Token audience mismatch');
  }
  if (
    firebaseConfig.projectId &&
    payload.iss !== `https://securetoken.google.com/${firebaseConfig.projectId}`
  ) {
    throw new Error('Token issuer mismatch');
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    throw new Error('Missing subject');
  }
  if (!payload.exp || payload.exp < nowSec) {
    throw new Error('Token expired');
  }
  return {
    uid: payload.sub,
    email: payload.email || '',
    emailVerified: Boolean(payload.email_verified),
  };
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const token = authHeader.slice(7).trim();
    const user = await verifyFirebaseIdToken(token);
    req.auth = user;
    next();
  } catch (err) {
    res.status(401).json({
      error: err instanceof Error ? err.message : 'Invalid authentication token',
    });
  }
}

function validateExternalHttpsUrl(rawUrl: string, allowedHosts?: string[]): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('External API URL must use HTTPS');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '169.254.169.254' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    throw new Error('Blocked private or loopback host');
  }
  if (allowedHosts && !allowedHosts.includes(host)) {
    throw new Error('Host not in allowlist');
  }
  return parsed;
}

function getIntegrationStatus() {
  const paystackSecret = Boolean(process.env.PAYSTACK_SECRET_KEY);
  const paystackPublic = Boolean(process.env.VITE_PAYSTACK_PUBLIC_KEY);
  const crediblyKey = Boolean(process.env.CREDIBLY_API_KEY);
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME || '';
  const cloudKey = Boolean(process.env.CLOUDINARY_API_KEY);
  const cloudSecret = Boolean(process.env.CLOUDINARY_API_SECRET);
  const resendKey = Boolean(process.env.RESEND_API_KEY);
  const termiiKey = Boolean(process.env.TERMII_API_KEY);
  const whatsappToken = Boolean(process.env.WHATSAPP_CLOUD_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

  return {
    paystack: {
      configured: paystackSecret && paystackPublic,
      publicKeyPresent: paystackPublic,
      missingVars: [
        ...(!paystackSecret ? ['PAYSTACK_SECRET_KEY'] : []),
        ...(!paystackPublic ? ['VITE_PAYSTACK_PUBLIC_KEY'] : []),
      ],
    },
    credibly: {
      configured: crediblyKey,
      baseUrl: process.env.CREDIBLY_BASE_URL || 'https://api.credably.ng/v1',
      missingVars: [
        ...(!crediblyKey ? ['CREDIBLY_API_KEY'] : []),
      ],
    },
    cloudinary: {
      configured: Boolean(cloudName) && cloudKey && cloudSecret,
      cloudName,
      missingVars: [
        ...(!cloudName ? ['CLOUDINARY_CLOUD_NAME'] : []),
        ...(!cloudKey ? ['CLOUDINARY_API_KEY'] : []),
        ...(!cloudSecret ? ['CLOUDINARY_API_SECRET'] : []),
      ],
    },
    email: {
      configured: resendKey,
      missingVars: !resendKey ? ['RESEND_API_KEY', 'NOTIFICATION_FROM_EMAIL'] : [],
    },
    smsWhatsapp: {
      configured: termiiKey || whatsappToken,
      missingVars: [
        ...(!termiiKey ? ['TERMII_API_KEY'] : []),
        ...(!whatsappToken ? ['WHATSAPP_CLOUD_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'] : []),
      ],
    },
  };
}

export const app = express();
app.set('trust proxy', 1);

// Paystack Webhook MUST receive raw body for HMAC-SHA512 verification
app.post(
  '/api/webhooks/paystack',
  express.raw({ type: 'application/json' }),
  (req: Request, res: Response) => {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) {
      res.status(503).json({ error: 'PAYSTACK_SECRET_KEY not configured' });
      return;
    }
    const signature = req.headers['x-paystack-signature'];
    if (typeof signature !== 'string') {
      res.status(401).json({ error: 'Missing Paystack signature' });
      return;
    }
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    const expectedHash = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
    if (expectedHash !== signature) {
      res.status(401).json({ error: 'Invalid Paystack webhook signature' });
      return;
    }

    try {
      const payload = JSON.parse(rawBody.toString('utf8')) as {
        event?: string;
        data?: { reference?: string; amount?: number; status?: string };
      };
      if (payload.event && payload.data?.reference) {
        webhookEvents.unshift({
          event: payload.event,
          reference: payload.data.reference,
          receivedAt: new Date().toISOString(),
        });
        if (webhookEvents.length > 100) webhookEvents.pop();
      }
      res.status(200).json({ received: true });
    } catch {
      res.status(400).json({ error: 'Invalid JSON payload' });
    }
  }
);

app.use(express.json({ limit: '1mb' }));

// Health & integration readiness (no secrets exposed)
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'luxe-appliances-api', timestamp: new Date().toISOString() });
});

app.get('/api/system/integrations', (_req, res) => {
  res.json(getIntegrationStatus());
});

// Server-side deterministic financial calculation
app.post('/api/orders/quote', requireAuth, (req: AuthedRequest, res: Response) => {
  const { items, coupon, shippingFeeNgn, freeThresholdNgn } = req.body as {
    items?: Array<{ unitPriceNgn: number; quantity: number; productId: string }>;
    coupon?: {
      code: string;
      discountType: 'percent' | 'fixed';
      discountValue: number;
      minOrderNgn: number;
      applicableProductIds?: string[];
      active: boolean;
    } | null;
    shippingFeeNgn?: number;
    freeThresholdNgn?: number;
  };

  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    res.status(400).json({ error: 'Invalid cart items' });
    return;
  }

  let subtotalNgn = 0;
  for (const item of items) {
    const price = Number(item.unitPriceNgn);
    const qty = Number(item.quantity);
    if (!Number.isFinite(price) || price < 0 || !Number.isInteger(qty) || qty < 1 || qty > 50) {
      res.status(400).json({ error: 'Invalid item price or quantity' });
      return;
    }
    subtotalNgn += price * qty;
  }

  let discountNgn = 0;
  if (coupon && coupon.active && subtotalNgn >= Number(coupon.minOrderNgn || 0)) {
    const applicable = Array.isArray(coupon.applicableProductIds) && coupon.applicableProductIds.length > 0
      ? items
          .filter((i) => coupon.applicableProductIds!.includes(i.productId))
          .reduce((acc, i) => acc + i.unitPriceNgn * i.quantity, 0)
      : subtotalNgn;

    if (applicable > 0) {
      if (coupon.discountType === 'percent') {
        const pct = Math.min(Math.max(Number(coupon.discountValue), 0), 90);
        discountNgn = Math.round((applicable * pct) / 100);
      } else {
        discountNgn = Math.min(Math.round(Number(coupon.discountValue)), applicable);
      }
    }
  }

  const baseShipping = Math.max(0, Math.round(Number(shippingFeeNgn || 0)));
  const threshold = Math.max(0, Number(freeThresholdNgn || 0));
  const finalShippingFeeNgn = threshold > 0 && subtotalNgn - discountNgn >= threshold ? 0 : baseShipping;
  const totalNgn = Math.max(0, subtotalNgn - discountNgn + finalShippingFeeNgn);

  res.json({
    subtotalNgn,
    discountNgn,
    shippingFeeNgn: finalShippingFeeNgn,
    totalNgn,
  });
});

// Paystack Initialize Transaction
app.post('/api/paystack/initialize', requireAuth, async (req: AuthedRequest, res: Response) => {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  const publicKey = process.env.VITE_PAYSTACK_PUBLIC_KEY;

  if (!secretKey || !publicKey) {
    res.status(503).json({
      configured: false,
      error: 'Paystack live credentials are not configured on the server.',
      missingVars: [
        ...(!secretKey ? ['PAYSTACK_SECRET_KEY'] : []),
        ...(!publicKey ? ['VITE_PAYSTACK_PUBLIC_KEY'] : []),
      ],
    });
    return;
  }

  const { email, amountNgn, reference, purpose, metadata } = req.body as {
    email?: string;
    amountNgn?: number;
    reference?: string;
    purpose?: string;
    metadata?: Record<string, unknown>;
  };

  if (
    !email ||
    typeof amountNgn !== 'number' ||
    amountNgn < 100 ||
    !reference ||
    !/^[a-zA-Z0-9_-]{6,100}$/.test(reference)
  ) {
    res.status(400).json({ error: 'Invalid Paystack initialization payload' });
    return;
  }

  if (redeemedReferences.has(reference)) {
    res.status(409).json({ error: 'Duplicate payment reference detected' });
    return;
  }

  try {
    const paystackResp = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        amount: Math.round(amountNgn * 100),
        currency: 'NGN',
        reference,
        metadata: {
          ...metadata,
          uid: req.auth!.uid,
          purpose: purpose || 'buy_now',
        },
      }),
    });

    const data = (await paystackResp.json()) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url: string; access_code: string; reference: string };
    };

    if (!paystackResp.ok || !data.status || !data.data) {
      res.status(400).json({ error: data.message || 'Paystack initialization failed' });
      return;
    }

    res.json({
      configured: true,
      publicKey,
      authorizationUrl: data.data.authorization_url,
      accessCode: data.data.access_code,
      reference: data.data.reference,
    });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Unable to reach Paystack API',
    });
  }
});

// Paystack Verify Transaction (Server-Authoritative)
app.post('/api/paystack/verify', requireAuth, async (req: AuthedRequest, res: Response) => {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  if (!secretKey) {
    res.status(503).json({
      verified: false,
      configured: false,
      error: 'PAYSTACK_SECRET_KEY is not configured on the server.',
    });
    return;
  }

  const { reference, expectedAmountNgn, purpose } = req.body as {
    reference?: string;
    expectedAmountNgn?: number;
    purpose?: string;
  };

  if (!reference || !/^[a-zA-Z0-9_-]{6,100}$/.test(reference)) {
    res.status(400).json({ verified: false, error: 'Invalid transaction reference' });
    return;
  }

  if (redeemedReferences.has(reference)) {
    res.status(409).json({
      verified: false,
      error: 'This transaction reference has already been redeemed.',
    });
    return;
  }

  try {
    const verifyResp = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: { Authorization: `Bearer ${secretKey}` },
      }
    );
    const payload = (await verifyResp.json()) as {
      status?: boolean;
      message?: string;
      data?: {
        status?: string;
        amount?: number;
        currency?: string;
        reference?: string;
        channel?: string;
        paid_at?: string;
        gateway_response?: string;
      };
    };

    if (!verifyResp.ok || !payload.status || !payload.data) {
      res.status(400).json({ verified: false, error: payload.message || 'Verification failed' });
      return;
    }

    const tx = payload.data;
    const paidNgn = (tx.amount || 0) / 100;
    if (tx.status !== 'success' || tx.currency !== 'NGN') {
      res.status(402).json({
        verified: false,
        error: `Transaction not successful (${tx.status || 'unknown'})`,
      });
      return;
    }
    if (typeof expectedAmountNgn === 'number' && paidNgn + 1 < expectedAmountNgn) {
      res.status(402).json({
        verified: false,
        error: `Paid amount (₦${paidNgn.toLocaleString()}) is less than required amount (₦${expectedAmountNgn.toLocaleString()}).`,
      });
      return;
    }

    const paidAt = tx.paid_at || new Date().toISOString();
    const verificationProof = crypto
      .createHmac('sha256', RECEIPT_SIGNING_SECRET)
      .update(`${reference}:${req.auth!.uid}:${paidNgn}:${paidAt}`)
      .digest('hex');

    redeemedReferences.set(reference, {
      uid: req.auth!.uid,
      amountNgn: paidNgn,
      verifiedAt: paidAt,
      purpose: purpose || 'buy_now',
    });

    res.json({
      verified: true,
      reference,
      amountNgn: paidNgn,
      channel: tx.channel || 'paystack',
      gatewayResponse: tx.gateway_response || 'Approved',
      paidAt,
      verificationProof,
    });
  } catch (err) {
    res.status(502).json({
      verified: false,
      error: err instanceof Error ? err.message : 'Unable to reach Paystack verification API',
    });
  }
});

// Credably Merchant API integration (official v1 customer + installment flow)
function findStringDeep(value: unknown, keys: string[]): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const candidate of Object.values(record)) {
    const found = findStringDeep(candidate, keys);
    if (found) return found;
  }
  return undefined;
}

function findBooleanDeep(value: unknown, keys: string[]): boolean | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    if (typeof record[key] === 'boolean') return record[key] as boolean;
  }
  for (const candidate of Object.values(record)) {
    const found = findBooleanDeep(candidate, keys);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findArrayDeep(value: unknown): Array<Record<string, unknown>> | undefined {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object');
  }
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ['data', 'items', 'results', 'products', 'customers']) {
    if (Array.isArray(record[key])) {
      return (record[key] as unknown[]).filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object');
    }
  }
  for (const candidate of Object.values(record)) {
    const found = findArrayDeep(candidate);
    if (found) return found;
  }
  return undefined;
}

function crediblyIdempotencyKey(uid: string, applicationNumber: string, action: string): string {
  return crypto.createHash('sha256').update(`luxe:${uid}:${applicationNumber}:${action}`).digest('hex');
}

async function crediblyRequest(
  pathName: string,
  apiKey: string,
  baseOrigin: string,
  options: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; idempotencyKey?: string } = {}
): Promise<{ status: number; data: any }> {
  const method = options.method || 'GET';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

  const response = await fetch(new URL(`/v1${pathName}`, baseOrigin), {
    method,
    headers,
    ...(method === 'POST' ? { body: JSON.stringify(options.body || {}) } : {}),
  });
  const raw = await response.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw.slice(0, 300) }; }
  if (!response.ok) {
    const message = data?.message || data?.error || `Credibly request failed (${response.status})`;
    const error = new Error(Array.isArray(message) ? message.join('; ') : String(message)) as Error & { status?: number; providerData?: unknown };
    error.status = response.status;
    error.providerData = data;
    throw error;
  }
  return { status: response.status, data };
}

app.post('/api/credibly/apply', requireAuth, async (req: AuthedRequest, res: Response) => {
  const apiKey = process.env.CREDIBLY_API_KEY;
  const baseUrl = process.env.CREDIBLY_BASE_URL || 'https://api.credably.ng';
  const {
    applicationNumber, customerName, customerEmail, customerPhone, items,
  } = req.body as {
    applicationNumber?: string;
    customerName?: string;
    customerEmail?: string;
    customerPhone?: string;
    items?: Array<{ productId?: string; name?: string; quantity?: number; unitPriceNgn?: number }>;
  };

  if (!customerName || !customerEmail || !customerPhone || !Array.isArray(items) || items.length !== 1) {
    res.status(400).json({ error: 'Credibly financing currently requires one eligible product per application and complete customer contact details.' });
    return;
  }
  const item = items[0];
  if (!item.productId || !item.name || Number(item.quantity || 1) !== 1) {
    res.status(400).json({ error: 'Please apply for one unit of one product at a time through Credibly.' });
    return;
  }
  if (!apiKey) {
    res.status(503).json({ configured: false, isLiveCredibly: false, status: 'awaiting_credentials', providerMessage: 'Credibly API key is not configured.' });
    return;
  }

  const appRef = applicationNumber || `BNPL_${Date.now()}`;
  try {
    const validatedBase = validateExternalHttpsUrl(baseUrl, ['api.credably.ng']);
    const origin = validatedBase.origin;

    // Credably merchant catalog IDs are distinct from Luxe's Firestore product IDs.
    const catalog = await crediblyRequest('/products?page=1&limit=100', apiKey, origin);
    let products = findArrayDeep(catalog.data) || [];
    const localSku = String(item.productId);
    const localName = String(item.name).trim().toLowerCase();
    const match = products.find((p) => {
      const sku = String(p.sku || p.SKU || p.externalId || p.externalReference || findStringDeep(p, ['sku', 'SKU', 'externalId']) || '').trim();
      const name = String(p.name || p.title || p.productName || '').trim().toLowerCase();
      return (sku && sku === localSku) || (name && name === localName);
    });
    let crediblyProductId = match ? findStringDeep(match, ['id', 'productId']) : undefined;

    // Automatically mirror a Luxe product into Credably when it is missing.
    // A stable SKU lets later checkouts find and reuse the same merchant record.
    if (!crediblyProductId) {
      const createdProduct = await crediblyRequest('/products', apiKey, origin, {
        method: 'POST',
        idempotencyKey: crediblyIdempotencyKey('luxe-catalog', localSku, 'product-create-v2'),
        body: {
          name: String(item.name).trim(),
          description: String(item.name).trim(),
          brand: String((item as any).brand || 'Luxe Appliances').trim(),
          category: (() => { const raw = String((item as any).category || '').trim().toUpperCase(); return ['PHONE', 'TABLET', 'LAPTOP', 'ELECTRONICS'].includes(raw) ? raw : 'ELECTRONICS'; })(),
          sku: localSku,
          price: Number(item.unitPriceNgn),
          stockQuantity: Math.max(1, Number(item.quantity || 1)),
        },
      });
      crediblyProductId = findStringDeep(createdProduct.data, ['productId', 'id']);
      if (!crediblyProductId) {
        const refreshed = await crediblyRequest('/products?page=1&limit=100', apiKey, origin);
        products = findArrayDeep(refreshed.data) || [];
        const createdMatch = products.find((p) => {
          const sku = String(p.sku || p.SKU || p.externalId || p.externalReference || findStringDeep(p, ['sku', 'SKU', 'externalId']) || '').trim();
          const name = String(p.name || p.title || p.productName || '').trim().toLowerCase();
          return (sku && sku === localSku) || (name && name === localName);
        });
        crediblyProductId = createdMatch ? findStringDeep(createdMatch, ['id', 'productId']) : undefined;
      }
      if (!crediblyProductId) {
        throw new Error('Credably did not return the new product ID. Please retry checkout; no financing application was submitted.');
      }
    }

    // Find the Credably customer by phone before creating a new profile.
    let lookupData: any = null;
    try {
      const lookup = await crediblyRequest('/customers/lookup', apiKey, origin, {
        method: 'POST',
        idempotencyKey: crediblyIdempotencyKey(req.auth!.uid, appRef, 'customer-lookup'),
        body: { phone: customerPhone },
      });
      lookupData = lookup.data;
    } catch (lookupError) {
      // Credably reports an unknown phone as an API error on some accounts.
      // Treat only that specific "not found" response as a new customer;
      // authentication, validation, rate-limit and service errors must still surface.
      const message = lookupError instanceof Error ? lookupError.message.toLowerCase() : '';
      const status = Number((lookupError as any)?.status || 0);
      const isMissingCustomer =
        status === 404 ||
        message.includes('no customer has this phone number') ||
        message.includes('customer not found') ||
        message.includes('no customer found');
      if (!isMissingCustomer) throw lookupError;
    }
    let customerId = lookupData ? findStringDeep(lookupData, ['customerId', 'id']) : undefined;
    let readyToApply = lookupData ? findBooleanDeep(lookupData, ['readyToApply', 'canApply']) : undefined;
    let customerWasJustCreated = false;

    if (!customerId) {
      const parts = customerName.trim().split(/\s+/);
      const firstName = parts.shift() || customerName.trim();
      const lastName = parts.join(' ') || firstName;
      const created = await crediblyRequest('/customers', apiKey, origin, {
        method: 'POST',
        idempotencyKey: crediblyIdempotencyKey(req.auth!.uid, appRef, 'customer-create'),
        body: { firstName, lastName, email: customerEmail, phone: customerPhone },
      });
      customerId = findStringDeep(created.data, ['customerId', 'id']);
      readyToApply = findBooleanDeep(created.data, ['readyToApply', 'canApply']) ?? false;
      customerWasJustCreated = true;
      if (!customerId) {
        throw new Error('Credibly created the customer invite but did not return a customer ID. Contact Credably support with the request ID.');
      }
    }

    if (readyToApply === false) {
      if (!customerWasJustCreated) {
        await crediblyRequest(`/customers/${encodeURIComponent(customerId)}/resend-invite`, apiKey, origin, {
          method: 'POST',
          idempotencyKey: crediblyIdempotencyKey(req.auth!.uid, appRef, 'customer-invite'),
        });
      }
      res.json({
        configured: true,
        isLiveCredibly: true,
        status: 'customer_invited',
        crediblyReference: customerId,
        providerMessage: 'Credably needs the customer to complete their profile from the secure invitation sent to their email before the credit application can proceed. No approval has been assumed.',
      });
      return;
    }

    // Credably must collect identity details such as date of birth directly
    // from the customer. Do not ask for those sensitive details on the Luxe
    // checkout form. If the merchant API requires DOB before creating an
    // installment, send the customer to Credably's official customer portal
    // instead of leaving them stuck on a raw validation error.
    let started: { status: number; data: any };
    try {
      started = await crediblyRequest('/installments', apiKey, origin, {
        method: 'POST',
        idempotencyKey: crediblyIdempotencyKey(req.auth!.uid, appRef, 'installment-start'),
        body: {
          productId: crediblyProductId,
          downPayment: 0,
          tenureMonths: 6,
          customerId,
        },
      });
    } catch (installmentError) {
      const providerMessage = installmentError instanceof Error ? installmentError.message : '';
      if (/dateOfBirth/i.test(providerMessage)) {
        res.json({
          configured: true,
          isLiveCredibly: true,
          status: 'awaiting_credentials',
          crediblyReference: customerId,
          checkoutUrl: 'https://customer.credably.ng',
          providerMessage: 'Credably needs the customer to complete their identity profile, including date of birth, in its secure customer portal before this installment can be created. Continue to Credably to complete those details. No financing decision or approval has been recorded yet.',
        });
        return;
      }
      throw installmentError;
    }
    const installmentId = findStringDeep(started.data, ['installmentId', 'id']);
    const state = String(findStringDeep(started.data, ['state', 'status']) || '').toLowerCase();
    if (!installmentId) throw new Error('Credibly did not return an installment ID; no checkout link was created.');

    if (state === 'declined') {
      const reason = findStringDeep(started.data, ['reason', 'declineReason', 'message']) || 'Credably declined this application.';
      const minimum = findStringDeep(started.data, ['minimumDownPayment', 'declineMinimumDownPayment']);
      res.status(422).json({
        configured: true,
        isLiveCredibly: true,
        status: 'declined',
        crediblyReference: installmentId,
        providerMessage: minimum ? `${reason} Credably's minimum down payment is ₦${minimum}. No application was approved.` : reason,
      });
      return;
    }

    if (state === 'requires_device') {
      const identifier = typeof req.body.deviceIdentifier === 'string' ? req.body.deviceIdentifier.trim() : '';
      if (!identifier) {
        res.status(409).json({
          configured: true,
          isLiveCredibly: true,
          status: 'requires_device',
          crediblyReference: installmentId,
          providerMessage: 'Credably requires the device IMEI or serial number before this application can be confirmed.',
        });
        return;
      }
      await crediblyRequest(`/installments/${encodeURIComponent(installmentId)}/device`, apiKey, origin, {
        method: 'POST',
        idempotencyKey: crediblyIdempotencyKey(req.auth!.uid, appRef, 'device-verify'),
        body: { identifier },
      });
    }

    const confirmed = await crediblyRequest(`/installments/${encodeURIComponent(installmentId)}/confirm`, apiKey, origin, {
      method: 'POST',
      idempotencyKey: crediblyIdempotencyKey(req.auth!.uid, appRef, 'installment-confirm'),
      body: { tenureMonths: 6, paymentInterval: 'WEEKLY' },
    });
    const checkoutUrl = findStringDeep(confirmed.data, ['checkoutUrl', 'checkoutURL', 'checkout_url', 'paymentUrl', 'url']);
    if (!checkoutUrl) {
      const finalState = findStringDeep(confirmed.data, ['state', 'status']) || state || 'pending';
      res.json({
        configured: true,
        isLiveCredibly: true,
        status: finalState,
        crediblyReference: installmentId,
        providerMessage: findStringDeep(confirmed.data, ['message']) || 'Credibly received the application but has not returned a customer checkout link yet.',
      });
      return;
    }
    const parsedCheckout = validateExternalHttpsUrl(checkoutUrl);
    if (parsedCheckout.hostname !== 'credably.ng' && !parsedCheckout.hostname.endsWith('.credably.ng')) {
      throw new Error('Credably returned a checkout link outside its trusted domain. Please contact support.');
    }
    res.json({
      configured: true,
      isLiveCredibly: true,
      crediblyReference: installmentId,
      status: 'submitted',
      checkoutUrl: parsedCheckout.toString(),
      providerMessage: 'Credibly has completed its assessment step and created a secure repayment checkout link.',
    });
  } catch (err) {
    const providerMessage = err instanceof Error ? err.message : 'Unable to complete the Credably application.';
    if (/dateOfBirth/i.test(providerMessage)) {
      res.json({
        configured: Boolean(apiKey),
        isLiveCredibly: Boolean(apiKey),
        status: 'awaiting_credentials',
        checkoutUrl: 'https://customer.credably.ng',
        providerMessage: 'Credably needs the customer to complete their identity profile, including date of birth, in its secure customer portal before financing can proceed. Continue there to complete those details. No financing decision or approval has been recorded yet.',
      });
      return;
    }
    const status = Number((err as any)?.status) || 502;
    res.status(status >= 400 && status < 600 ? status : 502).json({
      configured: Boolean(apiKey),
      isLiveCredibly: Boolean(apiKey),
      status: 'error',
      providerMessage,
    });
  }
});

app.get('/api/credibly/status/:reference', requireAuth, async (req: AuthedRequest, res: Response) => {
  const apiKey = process.env.CREDIBLY_API_KEY;
  const baseUrl = process.env.CREDIBLY_BASE_URL || 'https://api.credably.ng';
  if (!apiKey) {
    res.status(503).json({ configured: false, error: 'CREDIBLY_API_KEY is not configured.' });
    return;
  }
  const reference = req.params.reference;
  if (!reference || !/^[a-zA-Z0-9_-]{4,128}$/.test(reference)) {
    res.status(400).json({ error: 'Invalid Credably installment ID.' });
    return;
  }
  try {
    const validatedBase = validateExternalHttpsUrl(baseUrl, ['api.credably.ng']);
    const result = await crediblyRequest(`/installments/${encodeURIComponent(reference)}`, apiKey, validatedBase.origin);
    res.json({
      configured: true,
      reference,
      status: findStringDeep(result.data, ['state', 'status']) || 'pending',
      providerMessage: findStringDeep(result.data, ['message']) || 'Live installment status retrieved from Credably.',
      installment: result.data,
    });
  } catch (err) {
    res.status(Number((err as any)?.status) || 502).json({
      error: err instanceof Error ? err.message : 'Failed to query Credably installment status.',
    });
  }
});

// Credibly BNPL Webhook Callback
app.post('/api/webhooks/credibly', (req: Request, res: Response) => {
  const apiKey = process.env.CREDIBLY_API_KEY;
  if (!apiKey) {
    res.status(503).json({ error: 'CREDIBLY_API_KEY not configured' });
    return;
  }
  const authSig = req.headers['x-credibly-signature'];
  if (typeof authSig !== 'string' || !authSig.trim()) {
    res.status(401).json({ error: 'Missing Credibly webhook signature' });
    return;
  }
  const body = req.body as { reference?: string; status?: string };
  if (body?.reference && body?.status) {
    webhookEvents.unshift({
      event: `credibly.${body.status}`,
      reference: String(body.reference),
      receivedAt: new Date().toISOString(),
    });
    if (webhookEvents.length > 100) webhookEvents.pop();
  }
  res.status(200).json({ received: true });
});

// Cloudinary Signed Upload Parameters (Authenticated Admin Uploader)
app.post('/api/cloudinary/sign', requireAuth, (_req: AuthedRequest, res: Response) => {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    res.status(503).json({
      configured: false,
      missingVars: [
        ...(!cloudName ? ['CLOUDINARY_CLOUD_NAME'] : []),
        ...(!apiKey ? ['CLOUDINARY_API_KEY'] : []),
        ...(!apiSecret ? ['CLOUDINARY_API_SECRET'] : []),
      ],
      error: 'Cloudinary credentials not configured on the server.',
    });
    return;
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'luxe-appliances/products';
  const paramsToSign = `folder=${folder}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash('sha1').update(paramsToSign).digest('hex');

  res.json({
    configured: true,
    cloudName,
    apiKey,
    timestamp,
    folder,
    signature,
  });
});

// Automated Notification Dispatcher (Email via Resend, SMS via Termii, WhatsApp Cloud API)
app.post('/api/notifications/dispatch', requireAuth, async (req: AuthedRequest, res: Response) => {
  const { toEmail, toPhone, subject, message } = req.body as {
    toEmail?: string;
    toPhone?: string;
    subject?: string;
    message?: string;
  };

  if (!subject || !message) {
    res.status(400).json({ error: 'Notification subject and message are required' });
    return;
  }

  const results: Record<string, string> = {
    email: 'provider_unconfigured',
    sms: 'provider_unconfigured',
    whatsapp: 'provider_unconfigured',
  };

  const resendKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.NOTIFICATION_FROM_EMAIL || 'orders@luxeappliances.ng';
  if (resendKey && toEmail) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [toEmail],
          subject,
          text: message,
        }),
      });
      results.email = r.ok ? 'sent' : 'queued';
    } catch {
      results.email = 'queued';
    }
  }

  const termiiKey = process.env.TERMII_API_KEY;
  if (termiiKey && toPhone) {
    try {
      const r = await fetch('https://api.ng.termii.com/api/sms/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: toPhone,
          from: process.env.TERMII_SENDER_ID || 'LuxeApp',
          sms: message.slice(0, 300),
          type: 'plain',
          channel: 'generic',
          api_key: termiiKey,
        }),
      });
      results.sms = r.ok ? 'sent' : 'queued';
    } catch {
      results.sms = 'queued';
    }
  }

  const waToken = process.env.WHATSAPP_CLOUD_TOKEN;
  const waPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (waToken && waPhoneId && toPhone) {
    try {
      const normalizedPhone = toPhone.replace(/[^\d]/g, '');
      const r = await fetch(`https://graph.facebook.com/v20.0/${waPhoneId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: normalizedPhone,
          type: 'text',
          text: { body: `${subject}\n\n${message}` },
        }),
      });
      results.whatsapp = r.ok ? 'sent' : 'queued';
    } catch {
      results.whatsapp = 'queued';
    }
  }

  res.json({ results });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Luxe Appliances server listening on http://0.0.0.0:${port}`);
  });
}

if (!process.env.VERCEL) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

export default app;

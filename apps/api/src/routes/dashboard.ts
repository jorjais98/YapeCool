import { Router } from 'express';
import { withTenant } from '../db';
import { asyncHandler } from '../lib/http';
import { A, requireAuth, requirePerm } from '../middleware/auth';

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

dashboardRouter.get('/summary', requirePerm('reports:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const out = await withTenant(a.businessId, async (db) => {
    const tz: string = (await db.query(`SELECT timezone FROM businesses WHERE id=$1`, [a.businessId])).rows[0].timezone;
    const today = `(now() AT TIME ZONE $2)::date`;
    const inc = (await db.query(
      `SELECT COALESCE(sum(amount) FILTER (WHERE (occurred_at AT TIME ZONE $2)::date = ${today}),0) AS today_income,
              COALESCE(sum(amount) FILTER (WHERE (occurred_at AT TIME ZONE $2)::date = ${today} - 1),0) AS yesterday_income,
              (count(*) FILTER (WHERE (occurred_at AT TIME ZONE $2)::date = ${today}))::int AS today_count,
              (count(*) FILTER (WHERE (occurred_at AT TIME ZONE $2)::date = ${today} - 1))::int AS yesterday_count
         FROM transactions WHERE business_id=$1 AND kind='income' AND occurred_at >= now() - interval '3 days'`, [a.businessId, tz])).rows[0];
    const exp = (await db.query(
      `SELECT COALESCE(sum(m.amount),0) AS amount, count(*)::int AS n FROM cash_movements m
        WHERE m.business_id=$1 AND m.kind IN ('expense','withdrawal') AND (m.created_at AT TIME ZONE $2)::date = ${today}`, [a.businessId, tz])).rows[0];
    const review = (await db.query(`SELECT count(*)::int AS n FROM payments WHERE business_id=$1 AND status='needs_review'`, [a.businessId])).rows[0].n;
    const awaiting = (await db.query(`SELECT count(*)::int AS n, COALESCE(sum(total),0) AS amount FROM sales WHERE business_id=$1 AND status='awaiting_payment'`, [a.businessId])).rows[0];
    const series = (await db.query(
      `SELECT to_char(d,'YYYY-MM-DD') AS day, COALESCE(sum(t.amount),0) AS income
         FROM generate_series(((now() AT TIME ZONE $2)::date - 13)::timestamp, (now() AT TIME ZONE $2)::date::timestamp, interval '1 day') d
         LEFT JOIN transactions t ON t.business_id=$1 AND t.kind='income' AND (t.occurred_at AT TIME ZONE $2)::date = d::date
        GROUP BY d ORDER BY d`, [a.businessId, tz])).rows;
    const byProvider = (await db.query(
      `SELECT COALESCE(provider,'otro') AS provider, count(*)::int AS operations, sum(amount) AS total FROM payments
        WHERE business_id=$1 AND status='confirmed' AND (confirmed_at AT TIME ZONE $2)::date = ${today} GROUP BY 1 ORDER BY total DESC`, [a.businessId, tz])).rows;
    const stock = (await db.query(
      `SELECT (SELECT count(*)::int FROM products WHERE business_id=$1 AND status='active') AS products,
              COALESCE((SELECT sum(b.quantity_on_hand) FROM inventory_balances b JOIN products p ON p.business_id=b.business_id AND p.id=b.product_id WHERE b.business_id=$1 AND p.status='active'),0) AS units,
              COALESCE((SELECT sum(b.quantity_on_hand * p.cost_price) FROM inventory_balances b JOIN products p ON p.business_id=b.business_id AND p.id=b.product_id WHERE b.business_id=$1 AND p.status='active'),0) AS value,
              (SELECT count(*)::int FROM products p WHERE p.business_id=$1 AND p.status='active' AND p.track_stock
                 AND COALESCE((SELECT sum(b.quantity_on_hand) FROM inventory_balances b WHERE b.business_id=p.business_id AND b.product_id=p.id),0) <= p.min_stock) AS low_stock`, [a.businessId])).rows[0];
    const customers = (await db.query(`SELECT count(*)::int AS total, (SELECT count(*)::int FROM customer_portal_accounts WHERE business_id=$1 AND status='active') AS with_portal FROM customers WHERE business_id=$1 AND status='active'`, [a.businessId])).rows[0];
    const avg = (await db.query(`SELECT COALESCE(avg(total),0) AS avg_ticket, count(*)::int AS n FROM sales WHERE business_id=$1 AND status='paid' AND (paid_at AT TIME ZONE $2)::date = ${today}`, [a.businessId, tz])).rows[0];
    return { timezone: tz, income: inc, expenses: exp, needs_review: review, awaiting, series, by_provider: byProvider, stock, customers, ticket: avg };
  });
  res.json(out);
}));

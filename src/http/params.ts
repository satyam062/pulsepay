import type { Pool } from 'pg';
import { DomainError } from './errors';

/** Stricter than the validator's own uuid format, which also accepts urn:uuid: and would reach Postgres. */
export const uuidSchema = {
  type: 'string',
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
};

export const idParams = {
  params: { type: 'object', required: ['id'], properties: { id: uuidSchema } },
};

export async function requireTenant(pool: Pool, id: string): Promise<void> {
  const { rowCount } = await pool.query('SELECT 1 FROM tenants WHERE id = $1', [id]);
  if (rowCount === 0) throw new DomainError(404, 'TENANT_NOT_FOUND', 'No such tenant');
}

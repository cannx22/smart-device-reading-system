// Kullanım ve entegrasyon rehberi (/docs) — örnek adresler kurumun gerçek adresiyle üretilir.
import { sql } from '../../db.js';
import { config } from '../../config.js';
import { requireRole } from '../auth.js';
import { IDENTIFIER_KINDS } from '../../lib/identifiers.js';
import { CONNECTOR_TYPES } from '../../connectors/index.js';
import { DEFAULT_ALIASES } from '../../decoders/values.js';

export default async function docsRoutes(app) {
    app.get('/docs', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const metrics = await sql`SELECT code, name, unit, kind FROM metrics ORDER BY id`;
        return reply.render('docs', {
            title: 'Kullanım ve entegrasyon', metrics, IDENTIFIER_KINDS, TYPES: CONNECTOR_TYPES,
            aliases: DEFAULT_ALIASES, baseUrl: config.publicUrl,
        });
    });
}

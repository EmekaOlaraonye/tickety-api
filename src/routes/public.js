import * as events from '../services/event-service.js';
import { errorResponses, idParam, pageSchema } from '../schemas/common.js';

/**
 * The only routes on this API that need no token.
 *
 * Everything else here is for a signed-in client. These exist for the customer
 * web surface, whose entire job is to be reachable by people who do not have
 * an account yet: a link shared in a chat, a search result, a page a crawler
 * has to be able to render. Those callers have no token by definition, so
 * `/v1/events` — which takes `fastify.authenticate` — cannot serve them.
 *
 * Why this and not a public read on Firestore. Opening `allow read` on the
 * `Tickets` collection would have worked and was the first instinct, but it
 * publishes every field including the exact `Stock`, cannot be rate limited,
 * and bills a document read per crawl. Here the payload is narrowed by
 * [events.toPublicResource] and again by the response schemas below, the
 * global limiter counts anonymous callers by address, and the responses carry
 * cache headers a CDN can honour so the common case never reaches Firestore.
 *
 * Nothing on this router may read the caller. There is no `request.user`, and
 * a handler that assumed one would throw for every visitor.
 */

/** What an anonymous visitor is served. Compare `eventResource` in events.js. */
const publicEvent = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    category: { type: 'string' },
    description: { type: 'string' },
    location: { type: 'string' },
    startsAt: { type: ['string', 'null'], format: 'date-time' },
    durationMinutes: { type: ['integer', 'null'] },
    price: { type: 'number' },
    thumbnail: { type: 'string' },
    isFeatured: { type: 'boolean' },
    hasStarted: { type: 'boolean' },
    availability: {
      type: 'string',
      enum: ['available', 'low', 'soldOut'],
      description:
        'A band, not a count. The exact seats remaining are deliberately not ' +
        'published on an unauthenticated route.',
    },
    onSale: {
      type: 'boolean',
      description: 'False once the event has started or sold out.',
    },
  },
};

/**
 * Cached hard enough that a crawler or a shared link going viral is absorbed
 * upstream. A minute of staleness in a listing is not worth a Firestore read
 * per visitor; `stale-while-revalidate` means the slow path is never on the
 * critical path for a reader.
 */
const LISTING_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
const EVENT_CACHE = 'public, max-age=120, s-maxage=600, stale-while-revalidate=600';

export default async function publicRoutes(fastify) {
  fastify.get(
    '/events',
    {
      schema: {
        tags: ['public'],
        summary: 'List upcoming events (no token required)',
        // Overrides the document-wide `firebaseIdToken` requirement, so the
        // generated OpenAPI says plainly that this one is open.
        security: [],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 48, default: 24 },
            cursor: { type: 'string' },
            includePast: {
              type: 'boolean',
              default: false,
              description:
                'Past events are hidden by default so the shop window only ' +
                'shows what can still be bought.',
            },
          },
        },
        response: { 200: pageSchema(publicEvent), ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header('cache-control', LISTING_CACHE);

      return events.listPublic({
        limit: request.query.limit ?? 24,
        cursor: request.query.cursor ?? null,
        includePast: request.query.includePast === true,
      });
    }
  );

  fastify.get(
    '/events/:id',
    {
      schema: {
        tags: ['public'],
        summary: 'Fetch one event (no token required)',
        security: [],
        params: idParam,
        response: { 200: publicEvent, ...errorResponses },
      },
    },
    async (request, reply) => {
      // Served even once the event has started, because a link shared last
      // month should still render something rather than 404 — `hasStarted` and
      // `onSale` tell the page to present it as past.
      const doc = await events.getDocument(request.params.id);

      reply.header('cache-control', EVENT_CACHE);
      return events.toPublicResource(doc);
    }
  );
}

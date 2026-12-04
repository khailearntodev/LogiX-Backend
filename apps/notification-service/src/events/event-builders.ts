import { z } from 'zod';
import {
  AGENT_AUDIT_EVENT_TYPES,
  deliveryResultEventSchema,
  tripDispatchedEventV2Schema,
  type DomainEventEnvelope,
} from '@logix/messaging';
import { ServiceId } from '@logix/common';
import {
  NOTIFICATION_AUDIENCE_PERMISSIONS,
  NOTIFICATION_ENTITY_TYPES,
  NOTIFICATION_SEVERITIES,
  NOTIFICATION_TYPES,
} from '../notifications/notification.constants.js';
import {
  renderAgentScheduleCompletedTemplate,
  renderAgentScheduleFailedTemplate,
  renderDeliveryCompletedTemplate,
  renderDeliveryFailedTemplate,
  renderOrderPendingStockTemplate,
  renderTripDispatchedTemplate,
} from '../notifications/notification-templates.js';
import type { NotificationDraft } from './notification-draft.js';

const uuid = z.string().uuid();

const orderPendingStockPayloadSchema = z
  .object({
    orderId: uuid,
    warehouseId: uuid,
    pendingSince: z.string().datetime({ offset: true }),
    shortageItems: z
      .array(
        z
          .object({
            productId: uuid,
            requestedQuantity: z.string().min(1),
            availableQuantity: z.string().min(1),
          })
          .strict(),
      )
      .nonempty(),
  })
  .strict();

const orderPendingStockEventSchema = z
  .object({
    eventId: uuid,
    eventType: z.literal('OrderPendingStock'),
    eventVersion: z.literal(1),
    occurredAt: z.string().datetime({ offset: true }),
    producer: z.literal(ServiceId.ORDER_SERVICE),
    tenantId: uuid,
    actorId: uuid.nullable(),
    correlationId: uuid,
    causationId: uuid,
    aggregateType: z.literal('SalesOrder'),
    aggregateId: uuid,
    aggregateVersion: z.number().int().nonnegative(),
    payload: orderPendingStockPayloadSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (event.payload.orderId !== event.aggregateId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['payload', 'orderId'],
        message: 'Payload order identity must match the event aggregate',
      });
    }
  });

const agentScheduleRunPayloadSchema = z
  .object({
    scheduleId: uuid,
    userId: uuid,
    name: z.string().min(1),
    taskMode: z.enum(['AGENT_PROMPT', 'REMINDER']),
    scheduleType: z.enum(['ONCE', 'CRON']),
    status: z.string().min(1),
    timezone: z.string().min(1),
    nextRunAt: z.string().datetime({ offset: true }).nullable().optional(),
    runId: uuid,
    scheduleName: z.string().min(1),
    threadId: z.string().min(1).nullable().optional(),
    outputSummary: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
    scheduledFor: z.string().datetime({ offset: true }),
    finishedAt: z.string().datetime({ offset: true }),
  })
  .passthrough();

function makeAgentScheduleRunEventSchema<
  TEventType extends
    | typeof AGENT_AUDIT_EVENT_TYPES.SCHEDULE_RUN_COMPLETED
    | typeof AGENT_AUDIT_EVENT_TYPES.SCHEDULE_RUN_FAILED,
>(eventType: TEventType) {
  return z
    .object({
      eventId: uuid,
      eventType: z.literal(eventType),
      eventVersion: z.literal(1),
      occurredAt: z.string().datetime({ offset: true }),
      producer: z.literal(ServiceId.AGENT_SERVICE),
      tenantId: uuid,
      actorId: uuid.nullable(),
      correlationId: uuid,
      causationId: uuid,
      aggregateType: z.literal('AgentSchedule'),
      aggregateId: uuid,
      aggregateVersion: z.number().int().nonnegative(),
      payload: agentScheduleRunPayloadSchema,
    })
    .strict()
    .superRefine((event, context) => {
      if (event.payload.scheduleId !== event.aggregateId) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['payload', 'scheduleId'],
          message: 'Payload schedule identity must match the event aggregate',
        });
      }
    });
}

const agentScheduleRunCompletedEventSchema = makeAgentScheduleRunEventSchema(
  AGENT_AUDIT_EVENT_TYPES.SCHEDULE_RUN_COMPLETED,
);

const agentScheduleRunFailedEventSchema = makeAgentScheduleRunEventSchema(
  AGENT_AUDIT_EVENT_TYPES.SCHEDULE_RUN_FAILED,
);

interface EventBuilderEntry {
  parseAndBuild: (event: DomainEventEnvelope) => NotificationDraft;
}

function defineEventBuilder<T>(
  schema: z.ZodType<T>,
  build: (parsed: T) => NotificationDraft,
): EventBuilderEntry {
  return {
    parseAndBuild: (event) => build(schema.parse(event)),
  };
}

const EVENT_BUILDERS: Record<string, EventBuilderEntry> = {
  OrderPendingStock: defineEventBuilder(orderPendingStockEventSchema, (parsed) => ({
    ...renderOrderPendingStockTemplate(parsed.payload.orderId),
    type: NOTIFICATION_TYPES.ORDER_PENDING_STOCK,
    severity: NOTIFICATION_SEVERITIES.WARNING,
    entityType: NOTIFICATION_ENTITY_TYPES.SALES_ORDER,
    entityId: parsed.payload.orderId,
    deduplicationKey: `OrderPendingStock:${parsed.payload.orderId}:${parsed.aggregateVersion}`,
    data: { ...parsed.payload },
    audience: {
      kind: 'PERMISSION',
      code: NOTIFICATION_AUDIENCE_PERMISSIONS.ORDER_PENDING_STOCK,
    },
  })),

  TripDispatched: defineEventBuilder(tripDispatchedEventV2Schema, (parsed) => ({
    ...renderTripDispatchedTemplate(parsed.payload.tripId),
    type: NOTIFICATION_TYPES.TRIP_DISPATCHED,
    severity: NOTIFICATION_SEVERITIES.INFO,
    entityType: NOTIFICATION_ENTITY_TYPES.DELIVERY_TRIP,
    entityId: parsed.payload.tripId,
    deduplicationKey: `TripDispatched:${parsed.payload.tripId}:${parsed.payload.dispatchVersion}`,
    data: { ...parsed.payload },
    audience: {
      kind: 'USERS',
      userIds: [parsed.payload.assigneeUserId],
    },
  })),

  DeliveryFailed: defineEventBuilder(deliveryResultEventSchema, (parsed) => ({
    ...renderDeliveryFailedTemplate(parsed.payload.stopId),
    type: NOTIFICATION_TYPES.DELIVERY_FAILED,
    severity: NOTIFICATION_SEVERITIES.CRITICAL,
    entityType: NOTIFICATION_ENTITY_TYPES.DELIVERY_TRIP,
    entityId: parsed.payload.tripId,
    deduplicationKey: `DeliveryFailed:${parsed.payload.stopId}:${parsed.payload.attempt}`,
    data: { ...parsed.payload },
    audience: {
      kind: 'PERMISSION',
      code: NOTIFICATION_AUDIENCE_PERMISSIONS.DELIVERY_FAILED,
    },
  })),

  DeliveryCompleted: defineEventBuilder(deliveryResultEventSchema, (parsed) => ({
    ...renderDeliveryCompletedTemplate(parsed.payload.stopId),
    type: NOTIFICATION_TYPES.DELIVERY_COMPLETED,
    severity: NOTIFICATION_SEVERITIES.INFO,
    entityType: NOTIFICATION_ENTITY_TYPES.DELIVERY_TRIP,
    entityId: parsed.payload.tripId,
    deduplicationKey: `DeliveryCompleted:${parsed.payload.stopId}:${parsed.payload.attempt}`,
    data: { ...parsed.payload },
    audience: {
      kind: 'PERMISSION',
      code: NOTIFICATION_AUDIENCE_PERMISSIONS.DELIVERY_COMPLETED,
    },
  })),

  [AGENT_AUDIT_EVENT_TYPES.SCHEDULE_RUN_COMPLETED]: defineEventBuilder(
    agentScheduleRunCompletedEventSchema,
    (parsed) => ({
      ...renderAgentScheduleCompletedTemplate({
        scheduleName: parsed.payload.scheduleName,
        taskMode: parsed.payload.taskMode,
        outputSummary: parsed.payload.outputSummary,
      }),
      type: NOTIFICATION_TYPES.AGENT_SCHEDULE_COMPLETED,
      severity: NOTIFICATION_SEVERITIES.INFO,
      entityType: NOTIFICATION_ENTITY_TYPES.AGENT_SCHEDULE,
      entityId: parsed.payload.scheduleId,
      deduplicationKey: `AgentScheduleRun:${parsed.payload.runId}`,
      data: {
        scheduleId: parsed.payload.scheduleId,
        runId: parsed.payload.runId,
        scheduleName: parsed.payload.scheduleName,
        taskMode: parsed.payload.taskMode,
        scheduleType: parsed.payload.scheduleType,
        status: parsed.payload.status,
        threadId: parsed.payload.threadId ?? null,
        errorCode: null,
        scheduledFor: parsed.payload.scheduledFor,
        finishedAt: parsed.payload.finishedAt,
      },
      audience: {
        kind: 'USERS',
        userIds: [parsed.payload.userId],
      },
    }),
  ),

  [AGENT_AUDIT_EVENT_TYPES.SCHEDULE_RUN_FAILED]: defineEventBuilder(
    agentScheduleRunFailedEventSchema,
    (parsed) => ({
      ...renderAgentScheduleFailedTemplate({
        scheduleName: parsed.payload.scheduleName,
        errorCode: parsed.payload.errorCode,
      }),
      type: NOTIFICATION_TYPES.AGENT_SCHEDULE_FAILED,
      severity: NOTIFICATION_SEVERITIES.WARNING,
      entityType: NOTIFICATION_ENTITY_TYPES.AGENT_SCHEDULE,
      entityId: parsed.payload.scheduleId,
      deduplicationKey: `AgentScheduleRun:${parsed.payload.runId}`,
      data: {
        scheduleId: parsed.payload.scheduleId,
        runId: parsed.payload.runId,
        scheduleName: parsed.payload.scheduleName,
        taskMode: parsed.payload.taskMode,
        scheduleType: parsed.payload.scheduleType,
        status: parsed.payload.status,
        threadId: parsed.payload.threadId ?? null,
        errorCode: parsed.payload.errorCode ?? null,
        scheduledFor: parsed.payload.scheduledFor,
        finishedAt: parsed.payload.finishedAt,
      },
      audience: {
        kind: 'USERS',
        userIds: [parsed.payload.userId],
      },
    }),
  ),
};

export const SUPPORTED_NOTIFICATION_EVENT_TYPES = Object.keys(EVENT_BUILDERS);

export class InvalidNotificationEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidNotificationEventError';
  }
}

function assertTenantAndEvent(event: DomainEventEnvelope): void {
  if (!uuid.safeParse(event.tenantId).success || !uuid.safeParse(event.eventId).success) {
    throw new InvalidNotificationEventError('Notification event identities are invalid');
  }
}

export function buildNotificationDraft(
  event: DomainEventEnvelope,
): NotificationDraft | null {
  const builder = Object.hasOwn(EVENT_BUILDERS, event.eventType)
    ? EVENT_BUILDERS[event.eventType]
    : undefined;
  if (!builder) {
    return null;
  }

  assertTenantAndEvent(event);
  return builder.parseAndBuild(event);
}

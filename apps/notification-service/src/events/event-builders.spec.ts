import { randomUUID } from 'node:crypto';
import { ServiceId } from '@logix/common';
import { TRANSPORT_PERMISSIONS } from '@logix/auth';
import { buildNotificationDraft } from './event-builders.js';

const id = () => randomUUID();

describe('buildNotificationDraft', () => {
  it('builds a permission-targeted OrderPendingStock notification', () => {
    const orderId = id();
    const event = {
      eventId: id(),
      eventType: 'OrderPendingStock',
      eventVersion: 1,
      occurredAt: new Date().toISOString(),
      producer: ServiceId.ORDER_SERVICE,
      tenantId: id(),
      actorId: null,
      correlationId: id(),
      causationId: id(),
      aggregateType: 'SalesOrder',
      aggregateId: orderId,
      aggregateVersion: 4,
      payload: {
        orderId,
        warehouseId: id(),
        pendingSince: new Date().toISOString(),
        shortageItems: [{ productId: id(), requestedQuantity: '2', availableQuantity: '1' }],
      },
    };

    expect(buildNotificationDraft(event)).toMatchObject({
      type: 'ORDER_PENDING_STOCK',
      severity: 'WARNING',
      entityType: 'SalesOrder',
      entityId: orderId,
      link: `/orders/${orderId}`,
      deduplicationKey: `OrderPendingStock:${orderId}:4`,
      audience: { kind: 'PERMISSION', code: 'order:sales-order:read' },
    });
  });

  it('builds a driver-targeted TripDispatched notification', () => {
    const tripId = id();
    const assigneeUserId = id();
    const event = {
      eventId: id(),
      eventType: 'TripDispatched',
      eventVersion: 2,
      occurredAt: new Date().toISOString(),
      producer: ServiceId.TRANSPORT_SERVICE,
      tenantId: id(),
      actorId: id(),
      correlationId: id(),
      causationId: id(),
      aggregateType: 'DeliveryTrip',
      aggregateId: tripId,
      aggregateVersion: 2,
      payload: {
        contractVersion: 1,
        tenantId: '',
        tripId,
        warehouseId: id(),
        approvedPlanId: id(),
        dispatchRequestId: id(),
        dispatchVersion: 3,
        driverId: id(),
        assigneeUserId,
        vehicleId: id(),
        dispatchedAt: new Date().toISOString(),
        shipments: [
          {
            shipmentId: id(),
            orderId: id(),
            reservationGroupId: id(),
            orderVersion: 1,
          },
        ],
      },
    };
    event.payload.tenantId = event.tenantId;

    expect(buildNotificationDraft(event)).toMatchObject({
      type: 'TRIP_DISPATCHED',
      severity: 'INFO',
      entityType: 'DeliveryTrip',
      entityId: tripId,
      link: '/driver/trips',
      deduplicationKey: `TripDispatched:${tripId}:3`,
      audience: { kind: 'USERS', userIds: [assigneeUserId] },
    });
  });

  it('builds a dispatcher-targeted DeliveryFailed notification with bounded deduplicationKey', () => {
    const tenantId = id();
    const tripId = id();
    const stopId = id();
    const event = {
      eventId: id(),
      eventType: 'DeliveryFailed',
      eventVersion: 2,
      occurredAt: new Date().toISOString(),
      producer: ServiceId.TRANSPORT_SERVICE,
      tenantId,
      actorId: id(),
      correlationId: id(),
      causationId: id(),
      aggregateType: 'DeliveryTrip',
      aggregateId: tripId,
      aggregateVersion: 5,
      payload: {
        contractVersion: 1,
        tenantId,
        tripId,
        stopId,
        shipmentId: id(),
        attempt: 2,
        driverId: id(),
        assigneeUserId: id(),
        outcome: 'FAILED',
        occurredAt: new Date().toISOString(),
        reason: 'Khách không nghe máy',
        requestId: id(),
      },
    };

    const draft = buildNotificationDraft(event);
    expect(draft).toMatchObject({
      type: 'DELIVERY_FAILED',
      severity: 'CRITICAL',
      entityType: 'DeliveryTrip',
      entityId: tripId,
      link: '/transport',
      deduplicationKey: `DeliveryFailed:${stopId}:2`,
      audience: { kind: 'PERMISSION', code: TRANSPORT_PERMISSIONS.TRIP_DISPATCH },
    });
    expect(draft!.deduplicationKey.length).toBeLessThanOrEqual(100);
  });

  it('builds a dispatcher-targeted DeliveryCompleted notification', () => {
    const tenantId = id();
    const tripId = id();
    const stopId = id();
    const event = {
      eventId: id(),
      eventType: 'DeliveryCompleted',
      eventVersion: 2,
      occurredAt: new Date().toISOString(),
      producer: ServiceId.TRANSPORT_SERVICE,
      tenantId,
      actorId: id(),
      correlationId: id(),
      causationId: id(),
      aggregateType: 'DeliveryTrip',
      aggregateId: tripId,
      aggregateVersion: 6,
      payload: {
        contractVersion: 1,
        tenantId,
        tripId,
        stopId,
        shipmentId: id(),
        attempt: 1,
        driverId: id(),
        assigneeUserId: id(),
        outcome: 'DELIVERED',
        occurredAt: new Date().toISOString(),
        reason: null,
        requestId: id(),
      },
    };

    const draft = buildNotificationDraft(event);
    expect(draft).toMatchObject({
      type: 'DELIVERY_COMPLETED',
      severity: 'INFO',
      entityType: 'DeliveryTrip',
      entityId: tripId,
      link: '/transport',
      deduplicationKey: `DeliveryCompleted:${stopId}:1`,
      audience: { kind: 'PERMISSION', code: TRANSPORT_PERMISSIONS.TRIP_DISPATCH },
    });
  });

  it('ignores an unsupported event type without validating identities', () => {
    expect(
      buildNotificationDraft({
        eventId: 'not-a-uuid',
        eventType: 'OrderCreated',
        eventVersion: 1,
        occurredAt: new Date().toISOString(),
        producer: ServiceId.ORDER_SERVICE,
        tenantId: 'not-a-uuid',
        actorId: null,
        correlationId: id(),
        causationId: id(),
        aggregateType: 'SalesOrder',
        aggregateId: id(),
        aggregateVersion: 1,
        payload: {},
      }),
    ).toBeNull();
  });

  it('throws when OrderPendingStock payload orderId mismatches aggregateId', () => {
    const event = {
      eventId: id(),
      eventType: 'OrderPendingStock',
      eventVersion: 1,
      occurredAt: new Date().toISOString(),
      producer: ServiceId.ORDER_SERVICE,
      tenantId: id(),
      actorId: null,
      correlationId: id(),
      causationId: id(),
      aggregateType: 'SalesOrder',
      aggregateId: id(),
      aggregateVersion: 1,
      payload: {
        orderId: id(),
        warehouseId: id(),
        pendingSince: new Date().toISOString(),
        shortageItems: [{ productId: id(), requestedQuantity: '2', availableQuantity: '1' }],
      },
    };

    expect(() => buildNotificationDraft(event)).toThrow();
  });

  it('throws when DeliveryFailed outcome does not match eventType', () => {
    const tenantId = id();
    const tripId = id();
    const event = {
      eventId: id(),
      eventType: 'DeliveryFailed',
      eventVersion: 2,
      occurredAt: new Date().toISOString(),
      producer: ServiceId.TRANSPORT_SERVICE,
      tenantId,
      actorId: id(),
      correlationId: id(),
      causationId: id(),
      aggregateType: 'DeliveryTrip',
      aggregateId: tripId,
      aggregateVersion: 2,
      payload: {
        contractVersion: 1,
        tenantId,
        tripId,
        stopId: id(),
        shipmentId: id(),
        attempt: 1,
        driverId: id(),
        assigneeUserId: id(),
        outcome: 'DELIVERED',
        occurredAt: new Date().toISOString(),
        reason: null,
        requestId: id(),
      },
    };

    expect(() => buildNotificationDraft(event)).toThrow();
  });

  it('builds a user-targeted AgentScheduleRunCompleted notification for AGENT_PROMPT and REMINDER', () => {
    const tenantId = id();
    const userId = id();
    const scheduleId = id();
    const runId = id();
    const threadId = `sched_${scheduleId.replaceAll('-', '')}`;

    const promptDraft = buildNotificationDraft({
      eventId: id(),
      eventType: 'AgentScheduleRunCompleted',
      eventVersion: 1,
      occurredAt: '2026-12-04T10:00:00.123456Z',
      producer: ServiceId.AGENT_SERVICE,
      tenantId,
      actorId: userId,
      correlationId: id(),
      causationId: id(),
      aggregateType: 'AgentSchedule',
      aggregateId: scheduleId,
      aggregateVersion: 2,
      payload: {
        scheduleId,
        userId,
        name: 'Kiểm tra tồn kho kho HCM',
        taskMode: 'AGENT_PROMPT',
        scheduleType: 'CRON',
        status: 'ACTIVE',
        timezone: 'Asia/Ho_Chi_Minh',
        nextRunAt: '2026-12-05T10:00:00+00:00',
        runId,
        scheduleName: 'Kiểm tra tồn kho kho HCM',
        threadId,
        outputSummary: 'Tất cả SKU đều đủ tồn kho an toàn.',
        errorCode: null,
        scheduledFor: '2026-12-04T10:00:00+00:00',
        finishedAt: '2026-12-04T10:00:04.654321+00:00',
      },
    });

    expect(promptDraft).toMatchObject({
      type: 'AGENT_SCHEDULE_COMPLETED',
      severity: 'INFO',
      entityType: 'AgentSchedule',
      entityId: scheduleId,
      title: 'Lịch AI hoàn tất: Kiểm tra tồn kho kho HCM',
      body: 'Tất cả SKU đều đủ tồn kho an toàn.',
      link: null,
      deduplicationKey: `AgentScheduleRun:${runId}`,
      audience: { kind: 'USERS', userIds: [userId] },
      data: {
        scheduleId,
        runId,
        threadId,
        taskMode: 'AGENT_PROMPT',
        errorCode: null,
      },
    });
    expect(promptDraft!.deduplicationKey.length).toBeLessThanOrEqual(100);
    expect(promptDraft!.title.length).toBeLessThanOrEqual(200);

    const reminderRunId = id();
    const reminderDraft = buildNotificationDraft({
      eventId: id(),
      eventType: 'AgentScheduleRunCompleted',
      eventVersion: 1,
      occurredAt: '2026-12-04T10:30:00.000000Z',
      producer: ServiceId.AGENT_SERVICE,
      tenantId,
      actorId: userId,
      correlationId: id(),
      causationId: id(),
      aggregateType: 'AgentSchedule',
      aggregateId: scheduleId,
      aggregateVersion: 2,
      payload: {
        scheduleId,
        userId,
        name: 'Họp giao ban',
        taskMode: 'REMINDER',
        scheduleType: 'ONCE',
        status: 'COMPLETED',
        timezone: 'Asia/Ho_Chi_Minh',
        nextRunAt: null,
        runId: reminderRunId,
        scheduleName: 'Họp giao ban',
        threadId,
        outputSummary: 'Chuẩn bị báo cáo giao vận chiều.',
        errorCode: null,
        scheduledFor: '2026-12-04T10:30:00+00:00',
        finishedAt: '2026-12-04T10:30:01+00:00',
      },
    });

    expect(reminderDraft).toMatchObject({
      type: 'AGENT_SCHEDULE_COMPLETED',
      severity: 'INFO',
      title: 'Nhắc việc: Họp giao ban',
      body: 'Chuẩn bị báo cáo giao vận chiều.',
      audience: { kind: 'USERS', userIds: [userId] },
    });
  });

  it('builds a WARNING AgentScheduleRunFailed notification with mapped error messages', () => {
    const tenantId = id();
    const userId = id();
    const scheduleId = id();
    const runId = id();

    const revokedDraft = buildNotificationDraft({
      eventId: id(),
      eventType: 'AgentScheduleRunFailed',
      eventVersion: 1,
      occurredAt: '2026-12-04T10:00:00Z',
      producer: ServiceId.AGENT_SERVICE,
      tenantId,
      actorId: userId,
      correlationId: id(),
      causationId: id(),
      aggregateType: 'AgentSchedule',
      aggregateId: scheduleId,
      aggregateVersion: 3,
      payload: {
        scheduleId,
        userId,
        name: 'Kiểm tra đơn trễ',
        taskMode: 'AGENT_PROMPT',
        scheduleType: 'CRON',
        status: 'DISABLED',
        timezone: 'Asia/Ho_Chi_Minh',
        nextRunAt: null,
        runId,
        scheduleName: 'Kiểm tra đơn trễ',
        threadId: null,
        outputSummary: null,
        errorCode: 'USER_ACCESS_REVOKED',
        scheduledFor: '2026-12-04T10:00:00+00:00',
        finishedAt: '2026-12-04T10:00:01+00:00',
      },
    });

    expect(revokedDraft).toMatchObject({
      type: 'AGENT_SCHEDULE_FAILED',
      severity: 'WARNING',
      entityType: 'AgentSchedule',
      entityId: scheduleId,
      title: 'Lịch AI thất bại: Kiểm tra đơn trễ',
      body: 'Lịch đã bị tạm vô hiệu hóa do tài khoản không còn quyền truy cập.',
      deduplicationKey: `AgentScheduleRun:${runId}`,
      audience: { kind: 'USERS', userIds: [userId] },
      data: {
        errorCode: 'USER_ACCESS_REVOKED',
        status: 'DISABLED',
      },
    });

    const timeoutDraft = buildNotificationDraft({
      eventId: id(),
      eventType: 'AgentScheduleRunFailed',
      eventVersion: 1,
      occurredAt: '2026-12-04T10:05:00Z',
      producer: ServiceId.AGENT_SERVICE,
      tenantId,
      actorId: userId,
      correlationId: id(),
      causationId: id(),
      aggregateType: 'AgentSchedule',
      aggregateId: scheduleId,
      aggregateVersion: 4,
      payload: {
        scheduleId,
        userId,
        name: 'Kiểm tra đơn trễ',
        taskMode: 'AGENT_PROMPT',
        scheduleType: 'CRON',
        status: 'ACTIVE',
        timezone: 'Asia/Ho_Chi_Minh',
        nextRunAt: '2026-12-05T10:05:00+00:00',
        runId: id(),
        scheduleName: 'Kiểm tra đơn trễ',
        threadId: null,
        outputSummary: null,
        errorCode: 'RUN_TIMEOUT',
        scheduledFor: '2026-12-04T10:05:00+00:00',
        finishedAt: '2026-12-04T10:06:00+00:00',
      },
    });

    expect(timeoutDraft?.body).toBe('Tác vụ vượt quá thời gian xử lý cho phép.');
  });

  it('ignores non-run agent audit events such as AgentToolCalled and AgentScheduleCreated', () => {
    for (const eventType of ['AgentToolCalled', 'AgentScheduleCreated']) {
      expect(
        buildNotificationDraft({
          eventId: id(),
          eventType,
          eventVersion: 1,
          occurredAt: new Date().toISOString(),
          producer: ServiceId.AGENT_SERVICE,
          tenantId: id(),
          actorId: id(),
          correlationId: id(),
          causationId: id(),
          aggregateType: 'AgentSchedule',
          aggregateId: id(),
          aggregateVersion: 1,
          payload: {},
        }),
      ).toBeNull();
    }
  });
});

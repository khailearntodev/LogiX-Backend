export interface RenderedNotificationTemplate {
  title: string;
  body: string;
  link: string | null;
}

export function renderOrderPendingStockTemplate(
  orderId: string,
): RenderedNotificationTemplate {
  return {
    title: 'Đơn hàng đang thiếu tồn kho',
    body: `Đơn hàng ${orderId} chưa đủ tồn kho để xử lý.`,
    link: `/orders/${orderId}`,
  };
}

export function renderTripDispatchedTemplate(
  tripId: string,
): RenderedNotificationTemplate {
  return {
    title: 'Chuyến giao đã được điều phối',
    body: `Chuyến giao ${tripId} đã được điều phối cho tài xế.`,
    link: '/driver/trips',
  };
}

export function renderDeliveryFailedTemplate(
  stopId: string,
): RenderedNotificationTemplate {
  return {
    title: 'Giao hàng thất bại',
    body: `Điểm giao ${stopId} giao thất bại.`,
    link: '/transport',
  };
}

export function renderDeliveryCompletedTemplate(
  stopId: string,
): RenderedNotificationTemplate {
  return {
    title: 'Giao hàng hoàn tất',
    body: `Điểm giao ${stopId} đã hoàn tất.`,
    link: '/transport',
  };
}

export function renderAgentScheduleCompletedTemplate(params: {
  scheduleName: string;
  taskMode: 'AGENT_PROMPT' | 'REMINDER';
  outputSummary?: string | null;
}): RenderedNotificationTemplate {
  const { scheduleName, taskMode, outputSummary } = params;
  const trimmedSummary = outputSummary?.trim() ?? '';

  if (taskMode === 'REMINDER') {
    return {
      title: `Nhắc việc: ${scheduleName}`.slice(0, 200),
      body: (trimmedSummary || scheduleName).slice(0, 1000),
      link: null,
    };
  }

  return {
    title: `Lịch AI hoàn tất: ${scheduleName}`.slice(0, 200),
    body: (
      trimmedSummary ||
      'Tác vụ định kỳ đã hoàn tất. Mở Copilot để xem chi tiết.'
    ).slice(0, 1000),
    link: null,
  };
}

export function renderAgentScheduleFailedTemplate(params: {
  scheduleName: string;
  errorCode?: string | null;
}): RenderedNotificationTemplate {
  const { scheduleName, errorCode } = params;
  const code = errorCode?.trim() ?? '';

  let body: string;
  if (code === 'USER_ACCESS_REVOKED') {
    body =
      'Lịch đã bị tạm vô hiệu hóa do tài khoản không còn quyền truy cập.';
  } else if (code === 'RUN_TIMEOUT') {
    body = 'Tác vụ vượt quá thời gian xử lý cho phép.';
  } else if (code) {
    body = `Không thể thực hiện lịch tự động (${code}).`;
  } else {
    body = 'Không thể thực hiện lịch tự động.';
  }

  return {
    title: `Lịch AI thất bại: ${scheduleName}`.slice(0, 200),
    body,
    link: null,
  };
}

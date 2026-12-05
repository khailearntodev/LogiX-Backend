TRƯỜNG 	ĐH CÔNG NGHỆ THÔNG TIN       CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM
   KHOA CÔNG NGHỆ PHẦN MỀM                        Độc Lập - Tự Do - Hạnh Phúc
	Ngày 14 tháng 11 năm 2026
BÁO CÁO GIỮA KỲ KHÓA LUẬN TỐT NGHIỆP
Tên đề tài : XÂY DỰNG NỀN TẢNG LOGISTICS VÀ QUẢN LÝ CHUỖI CUNG ỨNG THÔNG MINH TÍCH HỢP AGENTIC AI.
Họ tên _ Mã số sinh viên thực hiện :
-	Nguyễn Quang Khải_23520677
-	Lê Bùi Quốc Huy_23520610
Hệ đào tạo : Đào tạo Chính Quy (CQUI)
Họ tên Giảng viên hướng dẫn : TS. Đỗ Thị Thanh Tuyền
I.	NHỮNG VIỆC ĐÃ HOÀN THÀNH (70%):
1.	Giai đoạn 1 (23/08/2026 – 05/09/2026):
-	Hoàn thành xây dựng tài liệu BRD chi tiết cho hệ thống.
-	Hoàn thành cấu hình và sử dụng các nền tảng dịch vụ để quản lý tiến độ làm việc như các Repo Github Backend và Frontend, đặc biệt là dịch vụ Backlog để 2 thành viên dễ dàng giao việc và theo dõi tiến độ.
-	Hoàn thành việc xây dựng và cấu hình cấu trúc package cho Backend và Frontend, thống nhất công nghệ sử dụng như sau:
o	BE: 9 service NestJS + prisma, 3 service Python Fast API + SQLAlchemy 2 + Alembic.
o	FE: Next.js, Tailwind v4, Shadcn.
-	Hoàn thành triển khai CI cho cả Backend và Frontend.
-	Hoàn thành việc xây dựng database ver 1 và triển khai, test kết nối ở tất cả service NestJS (prisma) và FastAPI Python (SQL Alchemy 2 + Alembic), đảm bảo tuân thủ đúng boundary kiến trúc Microservices.
2.	Giai đoạn 2 (06/09/2026 – 19/09/2026):
-	Hoàn thiện cơ chế xác thực, phân quyền và xác định tenant hiện tại của người dùng.
-	Hoàn thành việc triển khai chức năng quản lý tenant, bao gồm tạo mới, xem danh sách, cập nhật thông tin và thay đổi trạng thái hoạt động ở Backend và Frontend. 
-	Đã xây dựng template giao diện tổng thể cho ứng dụng web, bao gồm layout, sidebar, header, navigation và cấu trúc các trang chức năng chính.
-	Khởi tạo nền tảng cho AI Service, bao gồm cấu hình các thư viện cần thiết, xây dựng lớp abstraction cho AI provider và chuẩn bị các thành phần dùng chung. Trong giai đoạn này, nhóm chưa tích hợp AI Service với Frontend và chưa triển khai các nghiệp vụ Agentic AI.
-	Cấu hình và chuẩn hóa các thư viện nền tảng cho Backend, bao gồm logging, messaging, quản lý cấu hình và xử lý lỗi dùng chung giữa các service.
3.	Giai đoạn 3 (20/09/2026 – 03/10/2026):
-	Hoàn thiện chức năng quản lý tenant, bao gồm bổ sung khả năng thay đổi trạng thái hoạt động và chuẩn hóa phân quyền giữa các vai trò quản trị.
-	Rà soát và chuẩn hóa lại cơ chế xác thực, phân quyền theo vai trò để chuẩn bị áp dụng cho các chức năng nghiệp vụ mới.
-	Xây dựng hoàn chỉnh chức năng quản lý tài khoản, quản lý tổ chức, và phân quyền động cho user trong tổ chức.
-	Xây dựng xong chức năng quản lý dữ liệu nền của doanh nghiệp (khách hàng, sản phẩm, kho hàng, phương tiện), làm nền tảng dữ liệu cho các nghiệp vụ tiếp theo.
-	Hoàn thành chức năng quản lý tồn kho ở mức cơ bản, phục vụ theo dõi số lượng hàng hóa theo từng kho.
-	Xây dựng giao diện cho AI Agent.
-	Tiếp tục xây dựng nền tảng cho Agentic AI, bao gồm chuẩn hóa kết nối với các nhà cung cấp mô hình AI và bắt đầu hình thành cơ chế điều phối yêu cầu đầu tiên (Planner Agent).
4.	Giai đoạn 4 (04/10/2026 – 17/10/2026):
-	Xây dựng thành công phân hệ Quản lý đơn hàng (Sales Order Service) ở Backend.
-	Đã triển khai cơ chế Khóa giữ hàng tự động (Inventory Reservation) & Xử lý bất đồng bộ, và testing hoàn chỉnh flow nghiệp vụ chính của hệ thống, đảm bảo đầy đủ cơ chế retry, không mất mác dữ liệu.
-	Hoàn thành phân hệ Chuẩn bị hàng & Quản lý lô giao (Shipment Pool).
-	Hoàn thành giao diện Quản lý đơn hàng và Shipment trên Frontend.
-	Hoàn thành giao diện tương tác thông minh (AI Copilot / Assistant Chat UI) trên Frontend.
-	Hoàn thành Planner Agent hoàn chỉnh bằng LangGraph trong agent-service.
-	Hoàn thành triển khai hệ thống Tool Calling tích hợp với dữ liệu thực tế.
-	Nghiên cứu và chuẩn bị dữ liệu cho bài toán AI chuyên sâu (Forecast & Route)  
5.	Giai đoạn 5 (18/10/2026 – 31/10/2026):
-	Hoàn tất xây dựng phân hệ Quản lý chuyến giao & Điều phối xe.
-	Hoàn tất xây dựng 2 trang quản trị Tất cả Tổ chức & Tất cả Người dùng cho SUPER ADMIN.
-	Hoàn tất xây dựng Dashboard Giám sát vận hành (Operations Dashboard).
-	Đã triển khai mô hình Dự báo nhu cầu tồn kho (Demand Forecasting) bằng Prophet.
-	Đã triển khai thuật toán Tối ưu tuyến đường giao hàng (Route Optimization) bằng Google OR-Tools.
-	Mở rộng hệ thống Tool Calling cho AI Agent: Bổ sung các công cụ kích hoạt dự báo nhu cầu, truy vấn kết quả dự báo và đề xuất phương án gom đơn, tối ưu tuyến đường.
-	Phát triển giao diện Trực quan hóa dữ liệu AI (Forecast & Route Visualization) trên Frontend: Tích hợp biểu đồ đường xu hướng dự báo và bản đồ lộ trình di chuyển đề xuất của phương tiện.
-	Hoàn thiện luồng phê duyệt Human-in-the-Loop (HITL) cho bài toán điều phối.
6.	Giai đoạn 6 (01/11/2026 – 14/11/2026):
-	Thực hiện báo cáo + slide báo cáo giữa kỳ.
-	Xây dựng trang Landing Page cho hệ thống.
-	Phát triển Phân hệ Thực thi Chuyến xe dành cho Tài xế.
-	Dockerize hệ thống thành container.
-	Rà soát, fix các lỗi nếu có để chuẩn bị cho demo giữa kỳ
-	Hoàn thiện chức năng book lịch demo/đăng ký tư vấn sản phẩm và bộ Chính sách Sử dụng & Dữ liệu tuân thủ pháp luật Việt Nam.
7.	Giai đoạn 7 (15/11/2026 – 29/11/2026):
- Hoàn thiện phân hệ Thông báo (Notification Center) ở Backend và Frontend
- Mở rộng và hoàn thiện Agentic AI Layer: Tích hợp đa nhà cung cấp LLM (như OpenAI) qua lớp abstraction, kiểm chứng khả năng chuyển đổi AI model/provider không ảnh hưởng luồng nghiệp vụ lõi và đồng bộ hoàn chỉnh luồng dữ liệu sự kiện cho AI.
- Phát triển khả năng load lại và tiếp tục các cuộc hội thoại cũ của người dùng.
- Triển khai hạ tầng vận hành trên Kubernetes hỗ trợ mở rộng ngang (auto-scaling) ở môi trường Local.
- Bổ sung khả năng tùy chỉnh riêng bộ instruction riêng biệt cho từng tenant
- Thực hiện Load Test để đo lường response time, event processing latency, độ ổn định và khả năng chịu tải/mở rộng của toàn hệ thống. (Kết quả chi tiết nằm trong REPO Backend được đính kèm).
- Phát triển trung tâm quản lý hội thoại (lịch sử chat của người dùng).
- Hoàn thiện phân hệ Nhật ký kiểm toán (Audit Log) cho phép ghi nhận và tra cứu lịch sử thao tác theo người thực hiện, hành động, đối tượng, thời gian và correlation ID.
Tổng kết giai đoạn giữa kỳ: 
Tính đến giữa kỳ, nhóm đã hoàn thành khoảng 70% khối lượng công việc, bám sát đề cương và BRD. Hệ thống đã hoàn thiện nền tảng microservices multi-tenant, xác thực, phân quyền, quản lý tenant, người dùng, dữ liệu nền, đơn hàng, tồn kho, shipment và điều phối giao hàng.
Các chức năng chính của quy trình Order-to-Delivery đã được triển khai, bao gồm giữ hàng, chuẩn bị shipment, lập chuyến, gán xe/tài xế, tối ưu tuyến, xử lý bất đồng bộ và phê duyệt Human-in-the-Loop. Nền tảng Agentic AI cũng đã được xây dựng với Planner Agent, Tool Calling, dự báo nhu cầu bằng Prophet và tối ưu tuyến bằng OR-Tools.
Frontend đã hoàn thiện các giao diện quản trị, đơn hàng, shipment, điều phối, dashboard vận hành, AI Copilot và trực quan hóa dữ liệu.
II.	NHỮNG VIỆC CHƯA THỰC HIỆN (30%):
-	Hoàn thiện Notification Center, trạng thái đọc/chưa đọc và các thông báo cho thiếu hàng, giao thất bại, phân công tài xế, route ready và lỗi AI.
-	Hoàn thiện Audit Log và chức năng tra cứu lịch sử theo người thực hiện, hành động, đối tượng, thời gian và correlation ID.
-	Hoàn thiện monitoring, health check, log tập trung, quản lý cấu hình, secrets và triển khai trên môi trường staging.
-	Kiểm thử end-to-end toàn bộ quy trình Order-to-Delivery, từ tạo đơn, giữ hàng, chuẩn bị shipment, điều phối đến hoàn tất giao hàng.
-	Kiểm thử các cơ chế idempotency, retry, timeout, fallback, recovery và xử lý lỗi khi service, database hoặc message broker gặp sự cố.
-	Kiểm thử bảo mật, phân quyền, session/token và khả năng cách ly dữ liệu giữa các tenant.
-	Thực hiện load test, đo response time, event latency, độ ổn định và khả năng mở rộng ngang của hệ thống.
-	Xây dựng bộ dữ liệu benchmark cho Forecast, Route Optimization và Planner Agent.
-	Đánh giá Forecast bằng MAE, RMSE, MAPE; đánh giá Route Optimization theo tổng quãng đường, tải trọng và so sánh với baseline.
-	Xây dựng 50–100 kịch bản đánh giá Planner Agent, Tool Calling Accuracy, khả năng xử lý lỗi và so sánh với phương pháp rule-based.
-	Đánh giá khả năng thay đổi AI provider/model thông qua abstraction layer mà không ảnh hưởng đến nghiệp vụ cốt lõi.
-	Tổng hợp kết quả thực nghiệm, phân tích giới hạn và đề xuất hướng phát triển tiếp theo.
-	Hoàn thiện tài liệu kỹ thuật, hướng dẫn cài đặt, triển khai và sử dụng hệ thống.
-	Chuẩn hóa dữ liệu, kịch bản demo, báo cáo khóa luận, slide thuyết trình và bảo vệ.

III.	THUẬN LỢI VÀ KHÓ KHĂN TRONG QUÁ TRÌNH THỰC HIỆN KLTN: 
1.	Thuận lợi:
-	Đề tài có phạm vi, mục tiêu và yêu cầu nghiệp vụ được xác định tương đối rõ thông qua đề cương và BRD mà nhóm đã thực hiện.
-	Nhóm có sự phân công công việc cụ thể giữa phần nền tảng logistics,và phần Agentic AI.
-	Các thành viên đã thống nhất được công nghệ sử dụng như NestJS, FastAPI, Next.js, PostgreSQL, Kafka, Prophet, OR-Tools và LangGraph.
-	Hệ thống được xây dựng theo kiến trúc microservices và event-driven, giúp phân chia công việc, kiểm thử và mở rộng độc lập giữa các service.
-	Nhóm đã chủ động sử dụng GitHub, CI/CD, backlog và các tài liệu kiến trúc để quản lý mã nguồn, tiến độ và quá trình phát triển.
-	Đề tài có tính thực tiễn cao, giúp nhóm dễ dàng xác định các quy trình nghiệp vụ và xây dựng kịch bản demo tương ứng.
-	Nhóm nhận được sự hướng dẫn và góp ý trong quá trình phân tích yêu cầu, thiết kế kiến trúc và hoàn thiện hệ thống.
2.	Khó khăn:
-	Phạm vi đề tài lớn, bao gồm nhiều nghiệp vụ liên quan như đơn hàng, tồn kho, shipment, vận chuyển, dự báo, tối ưu tuyến và Agentic AI.
-	Kiến trúc microservices đòi hỏi phải xử lý nhiều vấn đề phức tạp như giao tiếp liên service, quản lý dữ liệu riêng biệt, đồng bộ trạng thái và xử lý sự kiện bất đồng bộ.
-	Việc bảo đảm tenant isolation, phân quyền động, idempotency, retry, timeout, fallback và recovery cần nhiều thời gian thiết kế và kiểm thử.
-	Tích hợp các mô hình và công cụ AI với nghiệp vụ thực tế phát sinh nhiều vấn đề về chuẩn hóa dữ liệu, quyền truy cập, xử lý lỗi và kiểm soát kết quả.
-	Việc xây dựng dữ liệu benchmark và đánh giá định lượng cho dự báo, tối ưu tuyến và Planner Agent còn gặp hạn chế về dữ liệu thực tế và thời gian thực hiện.
-	Các bài toán Forecast và Route Optimization yêu cầu kiến thức chuyên môn về xử lý chuỗi thời gian, thuật toán tối ưu và lựa chọn baseline phù hợp.
-	Kiểm thử hệ thống phân tán cần nhiều thành phần như database, Kafka, Redis và các service độc lập, nên việc thiết lập môi trường và tái hiện lỗi tương đối phức tạp.
-	Thời gian thực hiện có giới hạn trong khi nhóm phải đồng thời phát triển chức năng, kiểm thử, triển khai, viết tài liệu và chuẩn bị báo cáo.
-	Một số nội dung như load test, đánh giá khả năng mở rộng, monitoring và triển khai trên môi trường dùng chung cần thêm thời gian để hoàn thiện và thu thập số liệu đáng tin cậy.
Xác nhận của giảng viên hướng dẫn
•	Đồng ý cho sinh viên thực hiện tiếp KLTN 		
•	Không đồng ý cho sinh viên thực hiện tiếp KLTN       	                        
        	
GIẢNG VIÊN HD KÝ TÊN


TS. Đỗ Thị Thanh Tuyền	SINH VIÊN KÝ TÊN


Nguyễn Quang Khải – Lê Bùi Quốc Huy



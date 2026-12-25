/** Console order detail (/admin/orders/:orderId). Owner: orders maintainer. */
import { OrderDetailView } from "./OrderDetailView";

export default function AdminOrderDetailPage() {
  return <OrderDetailView area="console" />;
}

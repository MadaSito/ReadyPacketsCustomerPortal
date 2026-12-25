/** Customer order detail (/orders/:orderId). Owner: orders maintainer. */
import { OrderDetailView } from "./OrderDetailView";

export default function OrderDetailPage() {
  return <OrderDetailView area="customer" />;
}

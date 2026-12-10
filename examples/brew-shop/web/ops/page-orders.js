// Orders page: the order traces, with the recent-orders panel.
import { startPage } from '/console-page.js';
import { DATASETS } from '/console-data.js';
import { startOrders } from '/console-orders.js';

const page = startPage({ dataset: DATASETS.orders, single: true });
startOrders({
  list: document.getElementById('orders'),
  empty: document.getElementById('orders-empty'),
  onOpen: order => page.openTrace(order.corr, 'orders.place'),
});

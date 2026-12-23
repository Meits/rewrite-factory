import { ORDERS, STATUS_UK } from './data.js';

const th = (t) => `<th>${t}</th>`;
const row = (o) => `<tr><td>${o.id}</td><td>${o.client}</td><td>${STATUS_UK[o.status]}</td><td>${o.total}</td></tr>`;

export const renderPage = () => `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<title>Каталог замовлень</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="style.css">
</head>
<body>
<header>
<img class="logo" src="logo.png" alt="Логотип" width="48" height="48">
<h1>Замовлення</h1>
<button class="menu-btn" aria-label="Меню">Меню</button>
<nav>
${['Список:orders', 'Звіти:reports', 'Допомога:help'].map((s) => s.split(':')).map(([t, h]) => `<a href="#${h}">${t}</a>`).join('\n')}
</nav>
</header>
<main>
<h2>Останні замовлення</h2>
<table>
<thead><tr>${['Номер', 'Клієнт', 'Статус', 'Сума'].map(th).join('')}</tr></thead>
<tbody>
${ORDERS.map(row).join('\n')}
</tbody>
</table>
<a class="cta" href="#more">Показати ще</a>
<p class="note">Дані оновлюються щодня о 06:00.</p>
</main>
<script src="app.js"></script>
</body>
</html>
`;

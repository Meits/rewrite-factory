import './globals.css';

export const metadata = { title: 'Taskboard' };

export default function RootLayout({ children }) {
  return (
    <html lang="uk">
      <body>{children}</body>
    </html>
  );
}

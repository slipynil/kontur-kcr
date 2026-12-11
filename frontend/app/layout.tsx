import type { Metadata } from 'next';
import './globals.css';
import 'react-day-picker/style.css';
import './theme.css';
import './folio.css';
import Workspace from '@/components/workspace';
import { Login } from '@/components/login';
import { Suspense } from 'react';
import { initializeTheme } from '@/lib/theme';

export const metadata: Metadata = {
  title: 'Контур КЦР — контроль передачи документов',
  description: 'Реестр клиентов и контроль передачи оригиналов документов',
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="ru" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: initializeTheme }} /></head>
      <body>
        <Suspense fallback={<Login booting />}><Workspace /></Suspense>
        {children}
      </body>
    </html>
  );
}

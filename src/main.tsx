import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class RootErrorBoundary extends React.Component<{children: React.ReactNode}, ErrorBoundaryState> {
  state: ErrorBoundaryState = {hasError: false, message: ''};

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {hasError: true, message: error?.message || 'Unexpected startup error'};
  }

  componentDidCatch(error: Error) {
    console.error('Application error:', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#111214] text-zinc-100 flex items-center justify-center p-6">
          <div className="max-w-lg w-full bg-[#1c1e22] border border-[#343840] rounded-2xl p-6 space-y-4 shadow-2xl">
            <h1 className="text-lg font-bold text-yellow-400">COCESKI GA STUDIO v3</h1>
            <p className="text-sm text-zinc-300">
              Се појави грешка при стартување на апликацијата: {this.state.message}
            </p>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 bg-[#eab308] hover:bg-[#ca8a04] text-zinc-950 text-sm font-semibold rounded-lg"
            >
              Освежи
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

if (
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  (window.location.protocol === 'http:' || window.location.protocol === 'https:')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', {scope: './'}).catch(() => {});
  });
}

createRoot(document.getElementById('root')!).render(
  <RootErrorBoundary>
    <App />
  </RootErrorBoundary>
);

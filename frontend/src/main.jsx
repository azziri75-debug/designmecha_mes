import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { AuthProvider } from './contexts/AuthContext'
import { ApprovalBadgeProvider } from './contexts/ApprovalBadgeContext'
import { WorkOrderBadgeProvider } from './contexts/WorkOrderBadgeContext'
import { ThemeProvider } from './contexts/ThemeContext'
import App from './App.jsx'
import './index.css'

if (typeof window !== 'undefined') {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update())
      .catch(() => {});
  }
  try {
    if (!sessionStorage.getItem('__mesRootCacheRefreshed')) {
      sessionStorage.setItem('__mesRootCacheRefreshed', '1');
      fetch('/', { cache: 'reload', credentials: 'same-origin' }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <ThemeProvider>
        <AuthProvider>
          <ApprovalBadgeProvider>
            <WorkOrderBadgeProvider>
              <App />
            </WorkOrderBadgeProvider>
          </ApprovalBadgeProvider>
        </AuthProvider>
      </ThemeProvider>
    </BrowserRouter>
  </React.StrictMode>,
)

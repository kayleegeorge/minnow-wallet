import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/index.css';
import { ApprovalApp } from './ApprovalApp.js';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ApprovalApp />
  </React.StrictMode>,
);

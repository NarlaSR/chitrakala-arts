// ARCH-POS-01 (POS-1, POS-6): a sales-staff account goes to the sales screens, never to administration (API mocked).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act, Simulate } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import AdminLogin from '../pages/AdminLogin';
import { AuthProvider } from '../context/AuthContext';
import OwnerScreens from '../components/OwnerScreens';

jest.mock('../services/api', () => ({ authAPI: { login: jest.fn(), logout: jest.fn(), verify: jest.fn() } }));
const { authAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

let container; let root;
beforeEach(() => { localStorage.clear(); authAPI.logout.mockImplementation(() => localStorage.clear()); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function signIn(role) {
  authAPI.login.mockResolvedValue({ token: 't', user: { id: '1', username: 'u', role } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/ckk-secure-admin']}>
          <Routes>
            <Route path="/ckk-secure-admin" element={<AdminLogin />} />
            <Route path="/ckk-secure-admin/dashboard" element={<div>DASHBOARD</div>} />
            <Route path="/ckk-secure-admin/pos" element={<div>SALES SCREEN</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );
  });
  act(() => { Simulate.change(container.querySelector('#username'), { target: { value: 'u' } }); });
  act(() => { Simulate.change(container.querySelector('#password'), { target: { value: 'password' } }); });
  await act(async () => { Simulate.submit(container.querySelector('form')); });
  await settle();
}

it('the owner reaches the dashboard', async () => {
  await signIn('admin');
  expect(container.textContent).toContain('DASHBOARD');
});

it('a staff account goes to the sales screen, not to administration', async () => {
  await signIn('staff');
  expect(container.textContent).toContain('SALES SCREEN');
  expect(container.textContent).not.toContain('DASHBOARD');
  expect(authAPI.logout).not.toHaveBeenCalled();
});

it('a stored owner sign-in follows the account: the current role is applied when the app loads', async () => {
  localStorage.setItem('authToken', 't');
  localStorage.setItem('user', JSON.stringify({ id: '1', username: 'u', role: 'admin' }));
  authAPI.verify.mockResolvedValue({ valid: true, user: { id: '1', username: 'u', role: 'staff' } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<AuthProvider><div>APP</div></AuthProvider>); });
  await settle();
  expect(JSON.parse(localStorage.getItem('user')).role).toBe('staff');
});

it('an administration screen already open is left as soon as the account is no longer the owner', async () => {
  localStorage.setItem('authToken', 't');
  localStorage.setItem('user', JSON.stringify({ id: '1', username: 'u', role: 'admin' }));
  authAPI.verify.mockResolvedValue({ valid: true, user: { id: '1', username: 'u', role: 'staff' } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/ckk-secure-admin/settings']}>
          <Routes>
            <Route element={<OwnerScreens />}>
              <Route path="/ckk-secure-admin/settings" element={<div>OWNER SETTINGS</div>} />
            </Route>
            <Route path="/ckk-secure-admin/pos" element={<div>SALES SCREEN</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );
  });
  await settle();
  expect(container.textContent).toContain('SALES SCREEN');
  expect(container.textContent).not.toContain('OWNER SETTINGS');
});

it('an account that is neither stays on the sign-in page with the reason, and keeps no session', async () => {
  await signIn('visitor');
  expect(container.textContent).toContain('does not have access to administration');
  expect(container.textContent).not.toContain('DASHBOARD');
  expect(authAPI.logout).toHaveBeenCalled();
  expect(localStorage.getItem('authToken')).toBeNull();
});

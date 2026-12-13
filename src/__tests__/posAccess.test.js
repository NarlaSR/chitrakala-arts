// ARCH-POS-01 (POS-1): a sales-staff account is not let into administration (API mocked).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act, Simulate } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import AdminLogin from '../pages/AdminLogin';
import { AuthProvider } from '../context/AuthContext';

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

it('a staff account stays on the sign-in page with the reason, and keeps no session', async () => {
  await signIn('staff');
  expect(container.textContent).toContain('does not have access to administration');
  expect(container.textContent).not.toContain('DASHBOARD');
  expect(authAPI.logout).toHaveBeenCalled();
  expect(localStorage.getItem('authToken')).toBeNull();
});

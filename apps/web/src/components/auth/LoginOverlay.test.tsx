import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LoginOverlay } from './LoginOverlay.js';

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('LoginOverlay', () => {
  it('renders always-dark sign-in landmark, unsplit headline, plain <a> sign-in link, and simulated pipeline label', () => {
    window.history.replaceState({}, '', '/map?focus=team');
    render(<LoginOverlay />);

    const main = screen.getByRole('main', { name: 'Sign in' });
    expect(main.classList.contains('signal-login-dark')).toBe(true);

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toBe('Watch it move.');
    expect(heading.querySelector('em')?.textContent).toBe('move.');

    const signIn = screen.getByTestId('sign-in-button');
    expect(signIn.tagName).toBe('A');
    expect(signIn.getAttribute('href')).toBe('/auth/login?returnTo=%2Fmap%3Ffocus%3Dteam');

    expect(screen.getByTestId('login-pipeline-label').textContent).toBe('Preview · simulated');
    expect(screen.getByText('Socket.IO')).toBeTruthy();
    expect(screen.getByText('Kafka')).toBeTruthy();
    expect(screen.getByText('Map')).toBeTruthy();
  });

  it('shows login_failed banner and strips ?error= when dismissed', () => {
    window.history.replaceState({}, '', '/?error=login_failed');
    render(<LoginOverlay />);

    const banner = screen.getByTestId('login-error-banner');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('Sign-in could not be completed');

    const signIn = screen.getByTestId('sign-in-button');
    expect(signIn.getAttribute('href')).toBe('/auth/login?returnTo=%2F');

    const dismiss = screen.getByRole('button', { name: 'Dismiss sign-in error' });
    expect(dismiss.className).toContain('h-[44px]');
    expect(dismiss.className).toContain('w-[44px]');
    fireEvent.click(dismiss);

    expect(screen.queryByTestId('login-error-banner')).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('shows login_expired banner', () => {
    window.history.replaceState({}, '', '/?error=login_expired');
    render(<LoginOverlay />);

    const banner = screen.getByTestId('login-error-banner');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('Sign-in session expired');
  });

  it('marks container data-tab-hidden when visibilitychange toggles document.hidden', () => {
    render(<LoginOverlay />);
    const main = screen.getByRole('main', { name: 'Sign in' });
    expect(main.getAttribute('data-tab-hidden')).toBeNull();

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(main.getAttribute('data-tab-hidden')).toBe('true');

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    expect(main.getAttribute('data-tab-hidden')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../src/routing/breaker.js';

describe('CircuitBreaker', () => {
  it('opens after the failure threshold and rejects traffic', () => {
    const breaker = new CircuitBreaker(3, 1000);
    const now = 1000;
    breaker.failure(now);
    breaker.failure(now);
    expect(breaker.state(now)).toBe('closed');
    breaker.failure(now);
    expect(breaker.state(now)).toBe('open');
    expect(breaker.canAttempt(now)).toBe(false);
  });

  it('half-opens after the cooldown and allows one probe', () => {
    const breaker = new CircuitBreaker(2, 1000);
    breaker.failure(0);
    breaker.failure(0);
    expect(breaker.state(500)).toBe('open');
    expect(breaker.state(1000)).toBe('half-open');
    expect(breaker.acquire(1000)).toBe(true);
    expect(breaker.acquire(1000)).toBe(false);
  });

  it('closes again after a successful half-open probe', () => {
    const breaker = new CircuitBreaker(2, 1000);
    breaker.failure(0);
    breaker.failure(0);
    expect(breaker.acquire(1000)).toBe(true);
    breaker.success();
    expect(breaker.state(1000)).toBe('closed');
    expect(breaker.canAttempt(1000)).toBe(true);
  });

  it('re-opens when the half-open probe fails', () => {
    const breaker = new CircuitBreaker(2, 1000);
    breaker.failure(0);
    breaker.failure(0);
    breaker.acquire(1000);
    breaker.failure(1000);
    expect(breaker.state(1500)).toBe('open');
    expect(breaker.state(2000)).toBe('half-open');
  });
});

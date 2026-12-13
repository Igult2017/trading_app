// Minimal geolocation service
import { db } from '../db';
import { userProfiles } from '../../shared/schema';
import { eq } from 'drizzle-orm';
import { cacheGet, cacheSet } from '../lib/cache';

const CACHE_TTL_SEC = 7 * 24 * 60 * 60;

interface GeoResult {
  countryCode: string;
  countryName: string;
  source: 'ipapi' | 'ipinfo' | 'cache';
}

async function fetchFromIpapi(ip: string): Promise<any> {
  try {
    const res = await fetch(`https://ipapi.co/${ip}/json/`, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.country_code) {
      return { countryCode: data.country_code.toUpperCase(), countryName: data.country_code.toUpperCase(), source: 'ipapi' };
    }
    return null;
  } catch { return null; }
}

async function fetchFromIpinfo(ip: string): Promise<any> {
  try {
    const res = await fetch(`https://ipinfo.io/${ip}/json`, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.country) return { countryCode: data.country.toUpperCase(), countryName: data.country.toUpperCase(), source: 'ipinfo' };
    return null;
  } catch { return null; }
}

async function getCountryFromIpImpl(ip: string): Promise<any> {
  if (!ip || ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) return null;
  const cached = await cacheGet<any>(`geo:${ip}`);
  if (cached) return { ...cached, source: 'cache' };
  let result = await fetchFromIpapi(ip);
  if (!result) {
    try {
      const res = await fetch(`https://ipinfo.io/${ip}/json`, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (res.ok) { const data = await res.json(); if (data.country) return { countryCode: data.country.toUpperCase(), countryName: data.country.toUpperCase(), source: 'ipinfo' }; }
    } catch {}
  }
  if (!result) return null;
  await cacheSet(`geo:${ip}`, { countryCode: result.countryCode, countryName: result.countryName }, 7 * 24 * 60 * 60);
  return result;
}

async function getCountryFromIp(ip: string): Promise<any> {
  if (!ip || ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) return null;
  const cached = await cacheGet<any>(`geo:${ip}`);
  if (cached) return { ...cached, source: 'cache' };
  return getCountryFromIpImpl(ip);
}

async function autoFillUserCountry(userId: string, ip: string): Promise<boolean> {
  const { db } = await import('../db');
  const { userProfiles } = await import('../../shared/schema');
  const { eq } = await import('drizzle-orm');
  const [profile] = await db.select({ country: (await import('../../shared/schema')).userProfiles.country }).from((await import('../../shared/schema')).userProfiles).where(eq((await import('../../shared/schema')).userProfiles.id, userId)).limit(1);
  if (profile?.country) return false;
  const geo = await getCountryFromIp(ip);
  if (!geo) return false;
  await (await import('../db')).db.update((await import('../../shared/schema')).userProfiles).set({ country: geo.countryCode }).where(eq((await import('../../shared/schema')).userProfiles.id, userId));
  return true;
}

function getCountryName(code: string): string { return code.toUpperCase(); }

export { getCountryFromIp, autoFillUserCountry, getCountryName };
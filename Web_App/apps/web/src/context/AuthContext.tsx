'use client';

import React, { createContext, useContext, useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';

export interface User {
  id: string;
  email: string;
  employeeCode?: string;
  isSuperAdmin: boolean;
  companyId?: string | null;
  company?: {
    id: string;
    code: string;
    name: string;
  } | null;
  roles: string[];
  permissions: string[];
  employee?: {
    id: string;
    firstName: string;
    lastName: string;
    fullName: string;
    department?: string;
    designation?: string;
  } | null;
}

export interface Company {
  id: string;
  code: string;
  name: string;
}

export const KNOWN_COMPANIES: Company[] = [
  {
    id: 'SUPERBEE',
    code: 'SUPERBEE',
    name: 'Superbee Aeronautics Private Limited',
  },
  {
    id: 'GTIDS',
    code: 'GTIDS',
    name: 'Gram Tarang Inclusive Development Services Private Limited',
  },
  {
    id: 'CUTMAP',
    code: 'CUTMAP',
    name: 'Centurion University Admission Staff',
  },
];

function mergeWithKnownCompanies(fetched: Company[]): Company[] {
  const map = new Map<string, Company>();
  (fetched || []).forEach((c) => {
    if (c?.code) {
      if (c.code.toUpperCase() === 'GTIB') {
        map.set('CUTMAP', {
          ...c,
          code: 'CUTMAP',
          name: 'Centurion University Admission Staff',
        });
      } else {
        map.set(c.code.toUpperCase(), c);
      }
    }
  });
  KNOWN_COMPANIES.forEach((k) => {
    if (!map.has(k.code.toUpperCase())) {
      map.set(k.code.toUpperCase(), k);
    }
  });
  return Array.from(map.values());
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  activeCompany: Company | null;
  companies: Company[];
  isLoading: boolean;
  login: (identifier: string, password: string) => Promise<void>;
  loginWithGoogle: (idToken: string) => Promise<void>;
  logout: () => void;
  switchCompany: (company: Company | null) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [activeCompany, setActiveCompany] = useState<Company | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();

  useEffect(() => {
    let mounted = true;
    // Remove any legacy token keys from localStorage
    try {
      localStorage.removeItem('hrms_token');
      localStorage.removeItem('hrms_refresh_token');
    } catch (_) {}

    const restoreSession = async () => {
      const savedUser = localStorage.getItem('hrms_user');
      const savedActiveCompany = localStorage.getItem('hrms_active_company');

      try {
        // Verify active httpOnly cookie session with backend
        const profile = await api.get<any>('/auth/me');
        if (!mounted || !profile) return;

        const restoredUser: User = {
          id: profile.id,
          email: profile.email,
          employeeCode: profile.employeeCode,
          isSuperAdmin: profile.isSuperAdmin,
          companyId: profile.companyId,
          company: profile.company
            ? {
                id: profile.company.id,
                code: profile.company.code,
                name: profile.company.name,
              }
            : null,
          roles: (profile.roles || []).map((r: any) => r?.role?.name || r).filter(Boolean),
          permissions: [],
          employee: profile.employee || null,
        };

        localStorage.setItem('hrms_user', JSON.stringify(restoredUser));
        setToken('cookie-session');
        setUser(restoredUser);

        if (savedActiveCompany) {
          try {
            const parsed = JSON.parse(savedActiveCompany);
            if (parsed?.code?.toUpperCase() === 'GTIB') {
              parsed.code = 'CUTMAP';
              parsed.name = 'Centurion University Admission Staff';
              localStorage.setItem('hrms_active_company', JSON.stringify(parsed));
            }
            setActiveCompany(parsed);
          } catch (_) {
            setActiveCompany(restoredUser.company || null);
          }
        } else if (restoredUser.company) {
          const comp = { ...restoredUser.company };
          if (comp?.code?.toUpperCase() === 'GTIB') {
            comp.code = 'CUTMAP';
            comp.name = 'Centurion University Admission Staff';
          }
          setActiveCompany(comp);
        }

        const availableCompanies = await api.get<Company[]>('/companies').catch(() => []);
        if (!mounted) return;
        const merged = mergeWithKnownCompanies(availableCompanies);
        setCompanies(merged);
        if (!savedActiveCompany && merged.length > 0) {
          setActiveCompany(merged[0]);
          localStorage.setItem('hrms_active_company', JSON.stringify(merged[0]));
          localStorage.setItem('hrms_active_company_id', merged[0].id);
        }
      } catch {
        if (!mounted) return;
        if (savedUser) {
          localStorage.removeItem('hrms_user');
        }
        setToken(null);
        setUser(null);
      } finally {
        if (mounted) setIsLoading(false);
      }
    };

    restoreSession();
    return () => {
      mounted = false;
    };
  }, []);

  const login = async (identifier: string, password: string) => {
    const res = await api.post<{ user: User; tokens: { accessToken: string; refreshToken: string } }>(
      '/auth/login',
      { identifier, password },
    );

    localStorage.setItem('hrms_user', JSON.stringify(res.user));

    setToken('cookie-session');
    setUser(res.user);

    // Fetch user companies
    const availableCompanies = await api.get<Company[]>('/companies').catch(() => []);
    const merged = mergeWithKnownCompanies(availableCompanies);
    setCompanies(merged);

    if (res.user.company) {
      setActiveCompany(res.user.company);
      localStorage.setItem('hrms_active_company', JSON.stringify(res.user.company));
      localStorage.setItem('hrms_active_company_id', res.user.company.id);
    } else if (merged.length > 0) {
      setActiveCompany(merged[0]);
      localStorage.setItem('hrms_active_company', JSON.stringify(merged[0]));
      localStorage.setItem('hrms_active_company_id', merged[0].id);
    }

    router.push('/dashboard');
  };

  const loginWithGoogle = async (idToken: string) => {
    const res = await api.post<{ user: User; tokens: { accessToken: string; refreshToken: string } }>(
      '/auth/google',
      { idToken },
    );

    localStorage.setItem('hrms_user', JSON.stringify(res.user));

    setToken('cookie-session');
    setUser(res.user);

    const availableCompanies = await api.get<Company[]>('/companies').catch(() => []);
    const merged = mergeWithKnownCompanies(availableCompanies);
    setCompanies(merged);

    if (res.user.company) {
      setActiveCompany(res.user.company);
      localStorage.setItem('hrms_active_company', JSON.stringify(res.user.company));
      localStorage.setItem('hrms_active_company_id', res.user.company.id);
    } else if (merged.length > 0) {
      setActiveCompany(merged[0]);
      localStorage.setItem('hrms_active_company', JSON.stringify(merged[0]));
      localStorage.setItem('hrms_active_company_id', merged[0].id);
    }

    router.push('/dashboard');
  };

  const logout = () => {
    api.post('/auth/logout').catch(() => {});
    localStorage.removeItem('hrms_token');
    localStorage.removeItem('hrms_refresh_token');
    localStorage.removeItem('hrms_user');
    localStorage.removeItem('hrms_active_company');
    localStorage.removeItem('hrms_active_company_id');
    setToken(null);
    setUser(null);
    setActiveCompany(null);
    router.push('/login');
  };

  const switchCompany = (comp: Company | null) => {
    setActiveCompany(comp);
    if (comp) {
      localStorage.setItem('hrms_active_company', JSON.stringify(comp));
      localStorage.setItem('hrms_active_company_id', comp.id);
    } else {
      localStorage.removeItem('hrms_active_company');
      localStorage.setItem('hrms_active_company_id', 'ALL');
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        activeCompany,
        companies,
        isLoading,
        login,
        loginWithGoogle,
        logout,
        switchCompany,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

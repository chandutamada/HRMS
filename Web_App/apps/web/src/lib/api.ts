const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';

class ApiClient {
  private getHeaders(customHeaders: Record<string, string> = {}) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...customHeaders,
    };

    if (typeof window !== 'undefined') {
      const token = localStorage.getItem('hrms_token');
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const activeCompanyId = localStorage.getItem('hrms_active_company_id');
      if (activeCompanyId) {
        headers['x-company-id'] = activeCompanyId;
      }
    }

    return headers;
  }

  private async safeFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err: any) {
      if (err?.message === 'Failed to fetch' || err?.name === 'TypeError') {
        throw new Error(`Unable to connect to backend API at ${API_BASE_URL}. Please ensure backend server on port 4000 is running.`);
      }
      throw err;
    }
  }

  private refreshPromise: Promise<boolean> | null = null;

  private async tryRefreshToken(): Promise<boolean> {
    if (typeof window === 'undefined') return false;
    const refreshToken = localStorage.getItem('hrms_refresh_token');
    if (!refreshToken) return false;

    if (!this.refreshPromise) {
      this.refreshPromise = (async () => {
        try {
          const res = await fetch(`${API_BASE_URL}/auth/refresh`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken }),
          });
          if (!res.ok) return false;
          const json = await res.json().catch(() => null);
          const data = json?.data ?? json;
          if (!data?.accessToken) return false;
          localStorage.setItem('hrms_token', data.accessToken);
          if (data.refreshToken) {
            localStorage.setItem('hrms_refresh_token', data.refreshToken);
          }
          return true;
        } catch {
          return false;
        } finally {
          this.refreshPromise = null;
        }
      })();
    }

    return this.refreshPromise;
  }

  private async fetchWithRefresh(
    url: string,
    buildInit: () => RequestInit,
    endpoint: string,
  ): Promise<Response> {
    let res = await this.safeFetch(url, buildInit());
    if (res.status === 401 && !endpoint.startsWith('/auth/')) {
      const refreshed = await this.tryRefreshToken();
      if (refreshed) {
        res = await this.safeFetch(url, buildInit());
      }
    }
    return res;
  }

  async get<T = any>(endpoint: string, params?: Record<string, any>): Promise<T> {
    const url = new URL(`${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`);
    if (params) {
      Object.keys(params).forEach((key) => {
        if (params[key] !== undefined && params[key] !== null && params[key] !== '') {
          url.searchParams.append(key, String(params[key]));
        }
      });
    }

    const res = await this.fetchWithRefresh(
      url.toString(),
      () => ({
        method: 'GET',
        headers: this.getHeaders(),
      }),
      endpoint,
    );

    return this.handleResponse<T>(res);
  }

  async post<T = any>(endpoint: string, body?: any): Promise<T> {
    const res = await this.fetchWithRefresh(
      `${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`,
      () => ({
        method: 'POST',
        headers: this.getHeaders(),
        body: body ? JSON.stringify(body) : undefined,
      }),
      endpoint,
    );

    return this.handleResponse<T>(res);
  }

  async put<T = any>(endpoint: string, body?: any): Promise<T> {
    const res = await this.fetchWithRefresh(
      `${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`,
      () => ({
        method: 'PUT',
        headers: this.getHeaders(),
        body: body ? JSON.stringify(body) : undefined,
      }),
      endpoint,
    );

    return this.handleResponse<T>(res);
  }

  async patch<T = any>(endpoint: string, body?: any): Promise<T> {
    const res = await this.fetchWithRefresh(
      `${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`,
      () => ({
        method: 'PATCH',
        headers: this.getHeaders(),
        body: body ? JSON.stringify(body) : undefined,
      }),
      endpoint,
    );

    return this.handleResponse<T>(res);
  }

  async delete<T = any>(endpoint: string, body?: any): Promise<T> {
    const res = await this.fetchWithRefresh(
      `${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`,
      () => ({
        method: 'DELETE',
        headers: this.getHeaders(),
        body: body ? JSON.stringify(body) : undefined,
      }),
      endpoint,
    );

    return this.handleResponse<T>(res);
  }

  async download(endpoint: string): Promise<Blob> {
    const res = await this.fetchWithRefresh(
      `${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`,
      () => ({
        method: 'GET',
        headers: this.getHeaders(),
      }),
      endpoint,
    );

    if (!res.ok) {
      throw new Error(`Download failed with status ${res.status}`);
    }

    return res.blob();
  }

  private async handleResponse<T>(res: Response): Promise<T> {
    if (res.status === 401 && typeof window !== 'undefined') {
      localStorage.removeItem('hrms_token');
      localStorage.removeItem('hrms_refresh_token');
      localStorage.removeItem('hrms_user');
      if (!window.location.pathname.includes('/login')) {
        window.location.href = '/login';
      }
    }

    const json = await res.json().catch(() => null);

    if (!res.ok) {
      const errorMsg = json?.message || json?.error || `Request failed with status ${res.status}`;
      throw new Error(Array.isArray(errorMsg) ? errorMsg.join(', ') : errorMsg);
    }

    return (json?.data !== undefined ? json.data : json) as T;
  }
}

export const api = new ApiClient();

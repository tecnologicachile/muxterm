import React, { createContext, useContext, useState, useEffect } from 'react';
import axios from './axios';
import { cachedUser, rememberUser, wipeCache } from './localCache';

const AuthContext = createContext({});

export const useAuth = () => useContext(AuthContext);

export const AuthProvider = ({ children }) => {
  // The session kept on the device opens the page at once; the server
  // confirms it right after, and only its refusal ends it.
  const [user, setUser] = useState(cachedUser);
  const [loading, setLoading] = useState(() => !cachedUser());
  const [token, setToken] = useState(localStorage.getItem('token'));

  useEffect(() => {
    if (!token) { setLoading(false); return; }
    let alive = true, timer = null;
    const verify = async () => {
      try {
        const response = await axios.get('/api/auth/verify', {
          headers: { Authorization: `Bearer ${token}` }, timeout: 15000
        });
        if (!alive) return;
        rememberUser(response.data.user);
        setUser(response.data.user);
        setLoading(false);
      } catch (error) {
        if (!alive) return;
        // Out of reach is not a refusal: signing out here lost the session
        // to any dropped connection.
        if (!error.response || error.response.status !== 401) {
          timer = setTimeout(verify, 4000);
          return;
        }
        localStorage.removeItem('token');
        setToken(null);
        setUser(null);
        setLoading(false);
      }
    };
    verify();
    return () => { alive = false; clearTimeout(timer); };
  }, [token]);

  const login = async (username, password) => {
    try {
      const response = await axios.post('/api/auth/login', {
        username,
        password
      });
      const { token: newToken, user } = response.data;
      localStorage.setItem('token', newToken);
      rememberUser(user);
      setToken(newToken);
      setUser(user);
      return { success: true };
    } catch (error) {
      return { 
        success: false, 
        error: error.response?.data?.error || 'Login failed' 
      };
    }
  };

  const register = async (username, password) => {
    try {
      const response = await axios.post('/api/auth/register', {
        username,
        password
      });
      const { token: newToken, user } = response.data;
      localStorage.setItem('token', newToken);
      rememberUser(user);
      setToken(newToken);
      setUser(user);
      return { success: true };
    } catch (error) {
      return { 
        success: false, 
        error: error.response?.data?.error || 'Registration failed' 
      };
    }
  };

  const logout = () => {
    localStorage.removeItem('token');
    wipeCache();
    setToken(null);
    setUser(null);
  };

  const value = {
    user,
    token,
    loading,
    login,
    register,
    logout,
    isAdmin: user?.is_admin === 1
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};
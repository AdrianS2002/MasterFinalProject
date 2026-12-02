import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, tap, firstValueFrom, timeout } from 'rxjs';

export interface SignupData {
  username: string;
  password: string;
  address?: string;
  passphrase: string;
}

export interface SignupResponse {
  message: string;
  userId: number;
}

export interface LoginData {
  username: string;
  password: string;
}

export interface LoginResponse {
  message: string;
  user: any;
}

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  private apiUrl = 'http://localhost:3000/blockchain-api/auth';
  private userSubject = new BehaviorSubject<any>(null);
  public user$ = this.userSubject.asObservable();
  
  constructor(private http: HttpClient) {
    // The signed cookie is shared across tabs. Drop the previous owner's cached
    // point selection and let the route guards restore the current identity.
    window.addEventListener('storage', event => {
      if (event.key === 'grid-session-changed') window.location.reload();
    });
  }

  signup(data: SignupData): Observable<SignupResponse> {
    return this.http.post<SignupResponse>(`${this.apiUrl}/signup`, data);
  }

  async restore():Promise<void> {
    try {
      const user=await firstValueFrom(this.http.get(this.apiUrl+'/me',{withCredentials:true}).pipe(timeout(5000)));
      this.userSubject.next(user);
    } catch {this.userSubject.next(null);}
  }

  login(data: LoginData): Observable<LoginResponse> {
    return this.http.post<LoginResponse>(`${this.apiUrl}/login`, data, {withCredentials: true}).pipe(
      tap(response => {
        const mappedUser = {
          ...response.user,
          id: response.user.userId 
        };
        
        this.userSubject.next(mappedUser);
        localStorage.setItem('grid-session-changed', crypto.randomUUID());
        console.log('✅ User updated in AuthServicEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEe:', mappedUser);
      })
    );
  }
  
  logout(): void {
    this.http.post(`${this.apiUrl}/logout`, {}, {withCredentials: true}).subscribe(() =>
      localStorage.setItem('grid-session-changed', crypto.randomUUID()));
    this.userSubject.next(null);
    console.log('User logged out');
  }
}

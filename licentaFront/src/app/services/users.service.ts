import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface User {
  id: number;
  address: string;
  passphrase: string;
  username: string;
  user_password: string;
  role: string;
}

export interface ConsumptionPoint {
  name: string;
  address: string;
}

@Injectable({
  providedIn: 'root'
})
export class UsersService {
  private apiUrl = 'http://localhost:3000/blockchain-api/users';

  constructor(private http: HttpClient) {}

  getAllUsers(): Observable<User[]> {
    return this.http.get<User[]>(`${this.apiUrl}`, {withCredentials:true});
  }

  getUserById(id: number): Observable<User> {
    return this.http.get<User>(`${this.apiUrl}/${id}`, {withCredentials:true});
  }

  createUser(user: Partial<User>): Observable<any> {
    return this.http.post(`${this.apiUrl}`, user, {withCredentials:true});
  }

  updateUser(id: number, user: Partial<User>): Observable<any> {
    return this.http.put(`${this.apiUrl}/${id}`, user, {withCredentials:true});
  }

  deleteUser(id: number): Observable<any> {
    return this.http.delete(`${this.apiUrl}/${id}`, {withCredentials:true});
  }

  getConsumptionPointByUsername(username: string): Observable<ConsumptionPoint> {
    return this.http.get<ConsumptionPoint>(`${this.apiUrl}/consumption-point/${username}`, {withCredentials:true});
  }
}

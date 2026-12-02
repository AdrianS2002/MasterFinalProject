import { bootstrapApplication } from '@angular/platform-browser';
import { APP_INITIALIZER, importProvidersFrom } from '@angular/core';
import { AuthService } from './app/services/auth.service';
import { HttpClientModule } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { AppComponent } from './app/app.component';
//import './chartjs-plugin-zoom'
import { routes } from './app/app.routes';
bootstrapApplication(AppComponent, {
  providers: [
    provideRouter(routes),
    {provide:APP_INITIALIZER,multi:true,deps:[AuthService],useFactory:(auth:AuthService)=>()=>auth.restore()},
    importProvidersFrom(HttpClientModule)
  ]
});

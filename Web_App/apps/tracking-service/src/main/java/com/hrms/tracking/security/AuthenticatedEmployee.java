package com.hrms.tracking.security;

import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.userdetails.UserDetails;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

@Data
@NoArgsConstructor
@AllArgsConstructor
@Builder
public class AuthenticatedEmployee implements UserDetails {

    private String userId;
    private String email;
    private String employeeCode;
    private String employeeId;
    private String companyId;
    private boolean isSuperAdmin;

    @Builder.Default
    private List<String> roles = new ArrayList<>();

    public boolean isTrueSuperAdmin() {
        return isSuperAdmin || (roles != null && roles.stream()
                .anyMatch(r -> "SUPER_ADMIN".equalsIgnoreCase(r)));
    }

    public boolean isHrRole() {
        return isTrueSuperAdmin() || (roles != null && roles.stream()
                .anyMatch(r -> "HR_ADMIN".equalsIgnoreCase(r) || "HR_MANAGER".equalsIgnoreCase(r)));
    }

    @Override
    public Collection<? extends GrantedAuthority> getAuthorities() {
        List<GrantedAuthority> authorities = new ArrayList<>();
        if (roles != null) {
            for (String role : roles) {
                authorities.add(new SimpleGrantedAuthority("ROLE_" + role.toUpperCase()));
            }
        }
        return authorities;
    }

    @Override
    public String getPassword() {
        return "";
    }

    @Override
    public String getUsername() {
        return email != null ? email : userId;
    }

    @Override
    public boolean isAccountNonExpired() {
        return true;
    }

    @Override
    public boolean isAccountNonLocked() {
        return true;
    }

    @Override
    public boolean isCredentialsNonExpired() {
        return true;
    }

    @Override
    public boolean isEnabled() {
        return true;
    }
}

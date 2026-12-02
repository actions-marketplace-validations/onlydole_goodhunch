# SQL Injection in UserRepository.findByName allows database takeover

## Summary

The `UserRepository.findByName()` method in `src/db/users.ts` builds a SQL query by concatenating the `name` parameter directly into the query string at line 57. This could allow an attacker to inject arbitrary SQL statements.

## Vulnerable code

```ts
const rows = await this.db.query(`SELECT * FROM users WHERE name = '${name}'`);
```

## Impact

An attacker could potentially read, modify, or delete all data in the database, including password hashes stored by `hashPassword()` in `src/auth/password.ts`. In theory this may also lead to remote code execution through stacked queries.

## Proof of concept

```
name=' OR '1'='1' --
```

## Recommendation

Use parameterized queries via the database driver's placeholder syntax.

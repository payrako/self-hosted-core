export abstract class Managers {
  abstract current(): { tenant: string; digest: string; person: string };
  abstract confirm(password: string, factor?: string): Promise<void>;
  abstract limit(person: string): Promise<void>;
}

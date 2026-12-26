export interface CurrentUser {
  readonly id: number;
  readonly email: string;
  readonly name: string;
}

export interface CurrentUserResponse {
  readonly user: CurrentUser;
}

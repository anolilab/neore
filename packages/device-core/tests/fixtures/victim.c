#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(void){ static char s[64]; strcpy(s,"MEMSECRET-4f9a-victim"); volatile char *p=s; sleep(90); return p[0]; }
